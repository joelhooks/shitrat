import type { GitHubOctokit } from "./github-app.js"

interface RepoRef {
  owner: string
  repo: string
}

export type CiReadErrorCode =
  | "NOT_FOUND"
  | "PERMISSION_DENIED"
  | "RATE_LIMITED"
  | "CONFLICT"
  | "INVALID_INPUT"
  | "GITHUB_ERROR"
  | "DISPATCH_UNCONFIRMED"

export class CiReadError extends Error {
  constructor(
    readonly code: CiReadErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

const statusOf = (error: unknown): number | undefined =>
  typeof error === "object" && error !== null && "status" in error && typeof error.status === "number" ? error.status : undefined

const headerOf = (error: unknown, name: string): string | undefined => {
  if (typeof error !== "object" || error === null || !("response" in error)) return undefined
  const response = error.response as { headers?: Record<string, unknown> } | undefined
  const value = response?.headers?.[name]
  return value === undefined ? undefined : String(value)
}

const isRateLimited = (error: unknown): boolean => {
  const status = statusOf(error)
  if (status === 429) return true
  if (status !== 403) return false
  return headerOf(error, "x-ratelimit-remaining") === "0" || /rate limit/i.test(error instanceof Error ? error.message : "")
}

interface Meaning {
  notFound: string
  forbidden: string
  conflict?: string
  // GitHub answers an unknown sha with 422 "No commit found for SHA" rather than 404.
  unknownShaIs422?: boolean
  unprocessable?: string
}

// One call, one translation: callers say what a 404, 403 and 409 mean for the thing they asked for.
const translate = (error: unknown, meaning: Meaning): CiReadError => {
  if (error instanceof CiReadError) return error
  const status = statusOf(error)
  const detail = error instanceof Error ? error.message : String(error)
  if (isRateLimited(error)) {
    const reset = headerOf(error, "x-ratelimit-reset")
    const until = reset ? ` until ${new Date(Number(reset) * 1000).toISOString()}` : ""
    return new CiReadError("RATE_LIMITED", `GitHub rate limit reached for the shitratgit app${until}: ${detail}`, status)
  }
  if (status === 404 || (status === 422 && meaning.unknownShaIs422)) return new CiReadError("NOT_FOUND", meaning.notFound, status)
  if (status === 403) return new CiReadError("PERMISSION_DENIED", `${meaning.forbidden} (GitHub: ${detail})`, status)
  if (status === 409 && meaning.conflict) return new CiReadError("CONFLICT", `${meaning.conflict} (GitHub: ${detail})`, status)
  if (status === 422 && meaning.unprocessable) return new CiReadError("INVALID_INPUT", `${meaning.unprocessable} (GitHub: ${detail})`, status)
  return new CiReadError("GITHUB_ERROR", detail, status)
}

const call = async <T>(run: () => Promise<T>, meaning: Meaning): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    throw translate(error, meaning)
  }
}

export interface CheckRunSummary {
  id: number
  name: string
  status: string
  conclusion: string | null
  html_url: string | null
  app: string | null
}

export interface CommitStatusSummary {
  context: string
  state: string
  description: string | null
  target_url: string | null
}

// Conclusions that block a merge. neutral and skipped pass; stale is superseded by a newer run.
const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"])
const FAILING_STATES = new Set(["failure", "error"])

export const isFailingRun = (run: { conclusion: string | null }): boolean =>
  run.conclusion !== null && FAILING_CONCLUSIONS.has(run.conclusion)

export type CiVerdict = "success" | "failure" | "pending" | "none"

export interface WorkflowRunRef {
  id: number
  workflow_id: number
  event: string
  check_suite_id: number | null
  status: string | null
  created_at: string
}

export interface Supersession {
  workflow_run_id: number
  superseded_by: number
}

const runOrder = (left: WorkflowRunRef, right: WorkflowRunRef): number =>
  Date.parse(left.created_at) - Date.parse(right.created_at) || left.id - right.id

// Each workflow run on a head is its own check suite, so a cancelled earlier run of a workflow keeps
// its red rows beside the newer run's. Only the newest completed run of each workflow and event counts;
// runs older than it are superseded. A run for another event (a merge queue run of the same workflow)
// answers a different question, so it never replaces one. A newer run still going is kept, so the verdict reads pending.
export const supersededCheckSuites = (runs: readonly WorkflowRunRef[]): Map<number, Supersession> => {
  const byWorkflow = new Map<string, WorkflowRunRef[]>()
  for (const run of runs) {
    const key = `${run.workflow_id}\u0000${run.event}`
    byWorkflow.set(key, [...(byWorkflow.get(key) ?? []), run])
  }
  const superseded = new Map<number, Supersession>()
  for (const workflowRuns of byWorkflow.values()) {
    const newest = workflowRuns
      .filter((run) => run.status === "completed")
      .reduce<WorkflowRunRef | undefined>((best, run) => (best === undefined || runOrder(run, best) > 0 ? run : best), undefined)
    if (newest === undefined) continue
    for (const run of workflowRuns) {
      if (run.check_suite_id !== null && runOrder(run, newest) < 0) {
        superseded.set(run.check_suite_id, { workflow_run_id: run.id, superseded_by: newest.id })
      }
    }
  }
  return superseded
}

const readSupersession = async (
  octokit: GitHubOctokit,
  ref: RepoRef,
  sha: string,
): Promise<{ read: true; suites: Map<number, Supersession> } | { read: false; reason: string }> => {
  try {
    const runs = await call(
      () => octokit.paginate(octokit.rest.actions.listWorkflowRunsForRepo, { owner: ref.owner, repo: ref.repo, head_sha: sha, per_page: 100 }),
      {
        notFound: `Workflow runs for ${sha} in ${ref.owner}/${ref.repo} are not visible to the shitratgit app.`,
        forbidden: `Dropping superseded workflow runs ${ACTIONS_READ_MISSING}`,
      },
    )
    return {
      read: true,
      suites: supersededCheckSuites(
        runs.map((run) => ({
          id: run.id,
          workflow_id: run.workflow_id,
          event: run.event,
          check_suite_id: run.check_suite_id ?? null,
          status: run.status ?? null,
          created_at: run.created_at,
        })),
      ),
    }
  } catch (error) {
    if (error instanceof CiReadError) return { read: false, reason: error.message }
    throw error
  }
}

export const summarizeChecks = (runs: readonly CheckRunSummary[], statuses: readonly CommitStatusSummary[]) => {
  const byConclusion: Record<string, number> = {}
  for (const run of runs) {
    // An unfinished run has no conclusion yet; count it under its status (queued, in_progress, ...).
    const key = run.conclusion ?? run.status
    byConclusion[key] = (byConclusion[key] ?? 0) + 1
  }
  const byState: Record<string, number> = {}
  for (const status of statuses) byState[status.state] = (byState[status.state] ?? 0) + 1
  const failing = [
    ...runs.filter(isFailingRun).map((run) => run.name),
    ...statuses.filter((status) => FAILING_STATES.has(status.state)).map((status) => status.context),
  ]
  const pending = [
    ...runs.filter((run) => run.status !== "completed").map((run) => run.name),
    ...statuses.filter((status) => status.state === "pending").map((status) => status.context),
  ]
  const total = runs.length + statuses.length
  const verdict: CiVerdict = total === 0 ? "none" : failing.length > 0 ? "failure" : pending.length > 0 ? "pending" : "success"
  return {
    verdict,
    total,
    check_runs_by_conclusion: byConclusion,
    statuses_by_state: byState,
    failing,
    pending,
  }
}

export const readChecks = async (octokit: GitHubOctokit, ref: RepoRef, sha: string) => {
  const input = sha.trim()
  if (input.length === 0) throw new CiReadError("INVALID_INPUT", "Pass a commit sha or ref.")
  const meaning = {
    notFound: `${input} is not a commit, branch or tag in ${ref.owner}/${ref.repo}, or the shitratgit app cannot see the repository.`,
    forbidden: `Reading checks needs Checks: read and Commit statuses: read on the shitratgit app`,
    unknownShaIs422: true,
  }
  const runs = await call(
    () => octokit.paginate(octokit.rest.checks.listForRef, { owner: ref.owner, repo: ref.repo, ref: input, per_page: 100 }),
    meaning,
  )
  // The combined status carries url, so octokit.paginate cannot flatten it; walk the pages by hand.
  const first = await call(
    () => octokit.rest.repos.getCombinedStatusForRef({ owner: ref.owner, repo: ref.repo, ref: input, per_page: 100, page: 1 }),
    meaning,
  )
  const statuses = [...first.data.statuses]
  for (let page = 2; statuses.length < first.data.total_count; page += 1) {
    const next = await call(
      () => octokit.rest.repos.getCombinedStatusForRef({ owner: ref.owner, repo: ref.repo, ref: input, per_page: 100, page }),
      meaning,
    )
    if (next.data.statuses.length === 0) break
    statuses.push(...next.data.statuses)
  }
  const supersession = await readSupersession(octokit, ref, first.data.sha)
  const supersededBy = (run: (typeof runs)[number]) =>
    supersession.read && run.check_suite?.id !== undefined ? supersession.suites.get(run.check_suite.id) : undefined
  const checkRuns: CheckRunSummary[] = runs.filter((run) => supersededBy(run) === undefined).map((run) => ({
    id: run.id,
    name: run.name,
    status: run.status,
    conclusion: run.conclusion ?? null,
    html_url: run.html_url ?? null,
    app: run.app?.slug ?? null,
  }))
  const commitStatuses: CommitStatusSummary[] = statuses.map((status) => ({
    context: status.context,
    state: status.state,
    description: status.description ?? null,
    target_url: status.target_url ?? null,
  }))
  return {
    sha: first.data.sha,
    ref: input,
    check_runs: checkRuns,
    combined_status: {
      // GitHub reports "pending" for a commit with no statuses at all; statuses.length tells them apart.
      state: first.data.state,
      total: commitStatuses.length,
      statuses: commitStatuses,
    },
    superseded: supersession.read
      ? {
          read: true as const,
          check_runs: runs.flatMap((run) => {
            const by = supersededBy(run)
            return by === undefined ? [] : [{ id: run.id, name: run.name, conclusion: run.conclusion ?? null, ...by }]
          }),
        }
      : { read: false as const, reason: supersession.reason },
    summary: summarizeChecks(checkRuns, commitStatuses),
  }
}

export const readPullRequestStatus = async (octokit: GitHubOctokit, ref: RepoRef, number: number) => {
  const pull = await call(() => octokit.rest.pulls.get({ owner: ref.owner, repo: ref.repo, pull_number: number }), {
    notFound: `Pull request #${number} does not exist in ${ref.owner}/${ref.repo}, or the shitratgit app cannot see the repository.`,
    forbidden: `Reading a pull request needs Pull requests: read on the shitratgit app`,
  })
  const checks = await readChecks(octokit, ref, pull.data.head.sha)
  return {
    number: pull.data.number,
    url: pull.data.html_url,
    title: pull.data.title,
    state: pull.data.state,
    merged: pull.data.merged,
    draft: pull.data.draft ?? false,
    // null means GitHub is still computing it; read again in a few seconds.
    mergeable: pull.data.mergeable,
    mergeable_state: pull.data.mergeable_state,
    head: { sha: pull.data.head.sha, ref: pull.data.head.ref },
    base: { ref: pull.data.base.ref },
    labels: pull.data.labels.map((label) => label.name),
    checks: {
      sha: checks.sha,
      ...checks.summary,
      superseded_check_runs: checks.superseded.read ? checks.superseded.check_runs.length : null,
      failing_runs: checks.check_runs
        .filter(isFailingRun)
        .map((run) => ({ id: run.id, name: run.name, conclusion: run.conclusion, html_url: run.html_url, app: run.app })),
    },
  }
}

export const ACTIONS_READ_MISSING = "needs Actions: read permission on the shitratgit app"

const decodeLog = (data: unknown): string => {
  if (typeof data === "string") return data
  if (data instanceof ArrayBuffer || data instanceof Uint8Array) return new TextDecoder().decode(data)
  return String(data ?? "")
}

export const readJobLog = async (octokit: GitHubOctokit, ref: RepoRef, jobId: number, tail: number) => {
  if (!Number.isInteger(jobId) || jobId <= 0) throw new CiReadError("INVALID_INPUT", `${jobId} is not a job id.`)
  if (!Number.isInteger(tail) || tail < 0) throw new CiReadError("INVALID_INPUT", "--tail must be 0 (whole log) or a positive line count.")
  const meaning = {
    notFound: `Job ${jobId} does not exist in ${ref.owner}/${ref.repo}, or its logs have expired.`,
    forbidden: ACTIONS_READ_MISSING,
  }
  const job = await call(() => octokit.rest.actions.getJobForWorkflowRun({ owner: ref.owner, repo: ref.repo, job_id: jobId }), meaning)
  // GitHub answers with a 302 to a short-lived download URL; fetch follows it.
  const log = await call(
    () => octokit.rest.actions.downloadJobLogsForWorkflowRun({ owner: ref.owner, repo: ref.repo, job_id: jobId }),
    meaning,
  )
  const text = decodeLog(log.data)
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  const kept = tail === 0 ? lines : lines.slice(-tail)
  return {
    job_id: job.data.id,
    run_id: job.data.run_id,
    name: job.data.name,
    status: job.data.status,
    conclusion: job.data.conclusion,
    html_url: job.data.html_url,
    head_sha: job.data.head_sha,
    failed_steps: (job.data.steps ?? [])
      .filter((step) => isFailingRun({ conclusion: step.conclusion ?? null }))
      .map((step) => ({ number: step.number, name: step.name, conclusion: step.conclusion })),
    total_lines: lines.length,
    returned_lines: kept.length,
    truncated: kept.length < lines.length,
    log: kept.join("\n"),
  }
}

type WorkflowRun = Awaited<ReturnType<GitHubOctokit["rest"]["actions"]["getWorkflowRun"]>>["data"]

const runSummary = (run: WorkflowRun) => ({
  run_id: run.id,
  name: run.name ?? null,
  status: run.status,
  conclusion: run.conclusion,
  run_attempt: run.run_attempt ?? null,
  head_sha: run.head_sha,
  head_branch: run.head_branch,
  html_url: run.html_url,
})

export type RerunMode = "all" | "failed"

export interface RerunPolling {
  reads: number
  intervalMs: number
  sleep: (ms: number) => Promise<void>
}

// GitHub bumps run_attempt a few seconds after it accepts a rerun: read about every 2 s for about 10 s.
const DEFAULT_POLLING: RerunPolling = { reads: 5, intervalMs: 2000, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }

export const rerunWorkflowRun = async (
  octokit: GitHubOctokit,
  ref: RepoRef,
  runId: number,
  mode: RerunMode,
  dryRun: boolean,
  polling: RerunPolling = DEFAULT_POLLING,
) => {
  if (!Number.isInteger(runId) || runId <= 0) throw new CiReadError("INVALID_INPUT", `${runId} is not a workflow run id.`)
  const meaning: Meaning = {
    notFound: `Workflow run ${runId} does not exist in ${ref.owner}/${ref.repo}.`,
    forbidden: "GitHub refused the rerun: it needs Actions: write on the shitratgit app, and GitHub refuses runs older than 30 days",
    conflict: `Workflow run ${runId} cannot be rerun now; it is probably still running or already re-running`,
  }
  const before = runSummary((await call(() => octokit.rest.actions.getWorkflowRun({ owner: ref.owner, repo: ref.repo, run_id: runId }), meaning)).data)
  const base = { mode, before }
  if (dryRun) return { ...base, changed: false, after: before }
  const params = { owner: ref.owner, repo: ref.repo, run_id: runId }
  const accepted = await call(
    () => (mode === "failed" ? octokit.rest.actions.reRunWorkflowFailedJobs(params) : octokit.rest.actions.reRunWorkflow(params)),
    meaning,
  )
  // Report the run as GitHub reads back after accepting, not as we hope it looks.
  let after = before
  let reads = 0
  let confirmed = false
  while (reads < polling.reads && !confirmed) {
    if (reads > 0) await polling.sleep(polling.intervalMs)
    after = runSummary((await call(() => octokit.rest.actions.getWorkflowRun(params), meaning)).data)
    reads += 1
    confirmed = after.run_attempt !== null && before.run_attempt !== null && after.run_attempt > before.run_attempt
  }
  return { ...base, changed: true, github_status: accepted.status, attempt_confirmed: confirmed, readback_reads: reads, after }
}

const isDotSegment = (segment: string) => /^\.+$/.test(segment)

const requireRealRepo = (ref: RepoRef) => {
  if (isDotSegment(ref.owner) || isDotSegment(ref.repo))
    throw new CiReadError("INVALID_INPUT", `${ref.owner}/${ref.repo} is not a repository: an owner or repo made only of dots is never a GitHub name.`)
}

export const parseDispatchInputs = (pairs: readonly string[]): Record<string, string> => {
  const inputs: Record<string, string> = {}
  for (const pair of pairs) {
    const at = pair.indexOf("=")
    const key = at > 0 ? pair.slice(0, at) : ""
    if (key === "") throw new CiReadError("INVALID_INPUT", `--input ${JSON.stringify(pair)} is not key=value.`)
    if (key in inputs) throw new CiReadError("INVALID_INPUT", `--input ${key} is given twice.`)
    inputs[key] = pair.slice(at + 1)
  }
  return inputs
}

// Dispatch is not idempotent: every accepted call starts a new run. The preview reads the workflow and the ref's commit and writes nothing.
export const dispatchWorkflow = async (
  octokit: GitHubOctokit,
  ref: RepoRef,
  workflow: string,
  gitRef: string,
  inputs: Record<string, string>,
  dryRun: boolean,
) => {
  if (workflow.trim() === "" || workflow.includes("/")) {
    throw new CiReadError("INVALID_INPUT", `${JSON.stringify(workflow)} is not a workflow file name or id; pass e.g. ci.yml.`)
  }
  requireRealRepo(ref)
  if (gitRef.trim() === "") throw new CiReadError("INVALID_INPUT", "--ref must name a branch or tag.")
  const repo = `${ref.owner}/${ref.repo}`
  const meaning: Meaning = {
    notFound: `Workflow ${workflow} or ref ${gitRef} does not exist in ${repo}.`,
    forbidden: "GitHub refused the dispatch: it needs Actions: write on the shitratgit app",
    unprocessable: `GitHub refused to dispatch ${workflow} on ${gitRef}: the workflow needs a workflow_dispatch trigger on that ref, and inputs must match its declared inputs`,
  }
  const found = (await call(() => octokit.rest.actions.getWorkflow({ owner: ref.owner, repo: ref.repo, workflow_id: workflow }), meaning)).data
  const refMeaning: Meaning = {
    notFound: `Ref ${gitRef} does not exist in ${repo}.`,
    forbidden: "GitHub refused the commit read: it needs Contents: read on the shitratgit app",
    unknownShaIs422: true,
  }
  const commit = (await call(() => octokit.rest.repos.getCommit({ owner: ref.owner, repo: ref.repo, ref: gitRef }), refMeaning)).data
  const target = { workflow_id: found.id, name: found.name, path: found.path, state: found.state, ref: gitRef, ref_sha: commit.sha, inputs }
  if (found.state !== "active") throw new CiReadError("CONFLICT", `Workflow ${found.path} is ${found.state}; enable it before dispatching.`)
  if (dryRun) return { ...target, changed: false as const, run: null }
  let accepted: Awaited<ReturnType<typeof octokit.request>>
  try {
    accepted = await octokit.request("POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches", {
      owner: ref.owner,
      repo: ref.repo,
      workflow_id: found.id,
      ref: gitRef,
      inputs,
      return_run_details: true,
    })
  } catch (error) {
    const status = statusOf(error)
    // A transport failure or 5xx may follow an accepted dispatch, and GitHub has no idempotency key: say so instead of inviting a retry.
    if (status === undefined || status >= 500) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new DispatchUnconfirmedError(
        `The dispatch of ${found.path} on ${gitRef} may have started a run: GitHub gave no clear answer${status === undefined ? "" : ` (HTTP ${status})`}. List the workflow's runs on ${gitRef} before dispatching again. (GitHub: ${detail})`,
        { ...target, changed: "unknown" as const },
        status,
      )
    }
    throw translate(error, meaning)
  }
  const details = accepted.data as { workflow_run_id?: unknown } | undefined
  const runId = typeof details?.workflow_run_id === "number" ? details.workflow_run_id : null
  const base = { ...target, changed: true as const, github_status: accepted.status, run_id: runId }
  if (runId === null) return { ...base, run: null, readback_error: null }
  // The dispatch is accepted from here on: a failed readback is reported, never thrown, so no caller retries into a second run.
  try {
    const run = runSummary((await octokit.rest.actions.getWorkflowRun({ owner: ref.owner, repo: ref.repo, run_id: runId })).data)
    return { ...base, run, readback_error: null }
  } catch (error) {
    return { ...base, run: null, readback_error: error instanceof Error ? error.message : String(error) }
  }
}

export class DispatchUnconfirmedError extends CiReadError {
  constructor(
    message: string,
    readonly target: { workflow_id: number; path: string; ref: string; ref_sha: string; changed: "unknown" },
    status?: number,
  ) {
    super("DISPATCH_UNCONFIRMED", message, status)
  }
}

const repoPathPattern = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(\/[A-Za-z0-9_.\-/%]*)?(\?[A-Za-z0-9_.\-=&%,+]*)?$/


// A read-only GET scoped to one repository: callers that need a field no command prints read it here instead of reaching for a personal token.
export const readRepoPath = async (octokit: GitHubOctokit, ref: RepoRef, path: string) => {
  const match = repoPathPattern.exec(path)
  const segments = (match?.[3] ?? "").split("/").slice(1)
  if (
    !match ||
    isDotSegment(match[1]!) ||
    isDotSegment(match[2]!) ||
    match[1]!.toLowerCase() !== ref.owner.toLowerCase() ||
    match[2]!.toLowerCase() !== ref.repo.toLowerCase() ||
    segments.some((segment) => segment === "" || segment === "." || segment === ".." || /%2e|%2f/i.test(segment))
  )
    throw new CiReadError("INVALID_INPUT", `${path} is not a path under /repos/${ref.owner}/${ref.repo}; get reads only the named repository.`)
  const response = await call(() => octokit.request(`GET ${path}`), {
    notFound: `GitHub has nothing at ${path}.`,
    forbidden: `GitHub refused ${path} for the shitratgit app`,
  })
  return { path, github_status: response.status, data: response.data as unknown }
}

export type WorkflowSwitch = "enable" | "disable"

const wantedState = (action: WorkflowSwitch) => (action === "enable" ? "active" : "disabled_manually")

// Enable or disable one workflow: read the state first, write only when it differs, and read it back so the caller sees GitHub's answer, not ours.
export const setWorkflowState = async (octokit: GitHubOctokit, ref: RepoRef, workflow: string, action: WorkflowSwitch, dryRun: boolean) => {
  if (workflow.trim() === "" || workflow.includes("/") || isDotSegment(workflow))
    throw new CiReadError("INVALID_INPUT", `Pass the workflow file name (e.g. ship.yml) or numeric id, not a path: ${workflow}.`)
  requireRealRepo(ref)
  const repo = `${ref.owner}/${ref.repo}`
  const meaning: Meaning = {
    notFound: `Workflow ${workflow} does not exist in ${repo}.`,
    forbidden: "GitHub refused the workflow change: it needs Actions: write on the shitratgit app",
  }
  const before = (await call(() => octokit.rest.actions.getWorkflow({ owner: ref.owner, repo: ref.repo, workflow_id: workflow }), meaning)).data
  const target = { workflow_id: before.id, path: before.path, name: before.name, action, state_before: before.state }
  if (before.state === wantedState(action) || (action === "disable" && before.state.startsWith("disabled")))
    return { ...target, changed: false as const, state: before.state }
  if (dryRun) return { ...target, changed: false as const, state: before.state, would_set: wantedState(action) }
  await call(
    () =>
      action === "enable"
        ? octokit.rest.actions.enableWorkflow({ owner: ref.owner, repo: ref.repo, workflow_id: before.id })
        : octokit.rest.actions.disableWorkflow({ owner: ref.owner, repo: ref.repo, workflow_id: before.id }),
    meaning,
  )
  const after = (await call(() => octokit.rest.actions.getWorkflow({ owner: ref.owner, repo: ref.repo, workflow_id: before.id }), meaning)).data
  if (after.state !== wantedState(action))
    throw new CiReadError("GITHUB_ERROR", `GitHub accepted the ${action} of ${before.path} but it reads back as ${after.state}; read it again before acting.`)
  return { ...target, changed: true as const, state: after.state }
}
