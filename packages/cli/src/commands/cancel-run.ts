import { Args, Command, Options } from "@effect/cli"
import { Console, Effect, Option } from "effect"
import { homedir } from "node:os"
import path from "node:path"
import packageInfo from "../../package.json" with { type: "json" }
import { createRepoOctokit, parseRepo, type GitHubOctokit, type RepoRef } from "../github-app.js"
import { failure, json, success } from "../response.js"
import { GitHubCellError, isCellPlaceholder } from "../github-cell.js"
import { openAuditLog, PERMISSION, request, RunCancelError, sleep } from "./cancel-runs.js"

// One started run, cancelled only while every job outside the operator's allowlist is absent or completed as skipped.
// A job outside the allowlist that is queued, waiting, running or finished with any other conclusion refuses: it may be
// a deploy about to start, mid-apply, or a restore that must still run.
const READBACK = { reads: 12, intervalMs: 5000 }
const REFUSALS = ["WorkflowMismatch", "RunCompleted", "JobsOutsideAllowlist", "RunChanged", "NothingLive", "DuplicateJobName", "UnlistedReadyJob", "WorkflowUnreadable", "UnsupportedWorkflow", "UnsupportedEvent", "AmbiguousJobNames", "UncountableMatrix"]
// Scope: single-file workflows run by push or workflow_dispatch, where head_sha is the file GitHub executed. Anything else refuses.
const EVENTS = ["push", "workflow_dispatch"]
const CONTENTS = "repository contents: read"

type Job = { name: string; status: string | null; conclusion: string | null }
type RunSnapshot = { status: string | null; conclusion: string | null; event: string; attempt: number; path: string; head_sha: string; jobs: Job[] }
const fail = (code: string, message: string): never => { throw new RunCancelError(code, message) }

const readRun = async (octokit: GitHubOctokit, repo: RepoRef, runId: number, pinned?: number): Promise<RunSnapshot> => {
  const root = `/repos/${repo.owner}/${repo.repo}/actions/runs/${runId}`
  const run = (await request(`GET ${root}`, () => octokit.rest.actions.getWorkflowRun({ owner: repo.owner, repo: repo.repo, run_id: runId }))).data
  const attempt = pinned ?? run.run_attempt ?? 1
  const jobs = await request(`GET ${root}/attempts/${attempt}/jobs`, () => octokit.paginate(octokit.rest.actions.listJobsForWorkflowRunAttempt,
    { owner: repo.owner, repo: repo.repo, run_id: runId, attempt_number: attempt, per_page: 100 }))
  return { status: run.status, conclusion: run.conclusion, event: run.event, attempt, path: run.path, head_sha: run.head_sha, jobs: jobs.map((job) => ({ name: job.name, status: job.status, conclusion: job.conclusion })) }
}

export const blockingJobs = (jobs: Job[], allowed: ReadonlySet<string>) =>
  jobs.filter((job) => !allowed.has(job.name) && !(job.status === "completed" && job.conclusion === "skipped"))

// The workflow's job graph at the run's head_sha. GitHub lists a job only once it is evaluated, so a job whose needs have all
// completed but which is not listed yet may be a deploy about to start. Anything unreadable refuses; it is never treated as safe.
type GraphJob = { key: string; display: string | undefined; matrix: boolean; legs: number | undefined; needs: string[] }
// GitHub names each leg `name (values)`. Legs are countable only for a plain map of literal lists; include, exclude or an
// expression leaves the count unknown, and an unknown count is never treated as fully listed.
export const matrixLegs = (strategy: unknown): number | undefined => {
  const matrix = strategy !== null && typeof strategy === "object" ? (strategy as { matrix?: unknown }).matrix : undefined
  if (matrix === null || typeof matrix !== "object" || Array.isArray(matrix)) return undefined
  const axes = Object.entries(matrix as Record<string, unknown>)
  if (axes.length === 0 || axes.some(([axis, values]) => axis === "include" || axis === "exclude" || !Array.isArray(values) || values.length === 0 || values.some((value) => typeof value === "string" && value.includes("${{")))) return undefined
  return axes.reduce((product, [, values]) => product * (values as unknown[]).length, 1)
}
const unreadable = (detail: string): never => fail("WorkflowUnreadable", `Workflow file at the run's head_sha ${detail}. Cannot tell which jobs may start next. Nothing was sent.`)

export const parseWorkflowGraph = (text: string): GraphJob[] => {
  let parsed: unknown
  try { parsed = Bun.YAML.parse(text) } catch { return unreadable("is not valid YAML") }
  const jobs = parsed !== null && typeof parsed === "object" ? (parsed as { jobs?: unknown }).jobs : undefined
  if (jobs === null || typeof jobs !== "object" || Array.isArray(jobs) || Object.keys(jobs).length === 0) return unreadable("has no jobs map")
  const graph = Object.entries(jobs as Record<string, unknown>).map(([key, value]): GraphJob => {
    if (value === null || typeof value !== "object") return unreadable(`has a malformed job ${key}`)
    const job = value as { name?: unknown; needs?: unknown; strategy?: unknown; uses?: unknown }
    if (job.uses !== undefined) fail("UnsupportedWorkflow", `Job ${key} calls a reusable workflow, whose inner jobs this command cannot see. Only single-file workflows are supported. Nothing was sent.`)
    const needs = job.needs === undefined ? [] : typeof job.needs === "string" ? [job.needs] : Array.isArray(job.needs) && job.needs.every((need) => typeof need === "string") ? job.needs as string[] : unreadable(`has malformed needs on job ${key}`)
    const name = job.name === undefined ? key : typeof job.name === "string" ? job.name : unreadable(`has a malformed name on job ${key}`)
    return { key, display: name.includes("${{") ? undefined : name, matrix: job.strategy !== undefined, legs: job.strategy === undefined ? 1 : matrixLegs(job.strategy), needs }
  })
  const keys = new Set(graph.map((job) => job.key))
  for (const job of graph) for (const need of job.needs) if (!keys.has(need)) unreadable(`names an unknown need ${need} on job ${job.key}`)
  const names = graph.flatMap((job) => job.display === undefined ? [] : [job.display])
  const collisions = graph.flatMap((job) => job.display === undefined ? [] : names.filter((name, index) => (name === job.display && names.indexOf(name) !== index) || (job.matrix && name.startsWith(`${job.display} (`))))
  if (collisions.length) fail("AmbiguousJobNames", `Workflow jobs share a display name or collide with a matrix job's expanded names: ${[...new Set(collisions)].join(", ")}. A listed name could belong to either job. Nothing was sent.`)
  return graph
}

const listedFor = (job: GraphJob, jobs: Job[]) => job.display === undefined ? undefined : jobs.filter((listed) => listed.name === job.display
  || (job.matrix && listed.name.startsWith(`${job.display} (`)))

export const unlistedReadyJobs = (graph: GraphJob[], jobs: Job[]) => {
  const byKey = new Map(graph.map((job) => [job.key, job]))
  const fullyListed = (job: GraphJob) => {
    const listed = listedFor(job, jobs)
    return listed !== undefined && listed.length > 0 && (!job.matrix || job.legs === undefined || listed.length >= job.legs) ? listed : undefined
  }
  const complete = (key: string) => fullyListed(byKey.get(key)!)?.every((job) => job.status === "completed") ?? false
  return graph.filter((job) => !fullyListed(job) && job.needs.every(complete)).map((job) => job.display ?? job.key)
}

const readWorkflow = async (octokit: GitHubOctokit, repo: RepoRef, file: string, ref: string) => {
  let data: unknown
  try { data = (await request(`GET /repos/${repo.owner}/${repo.repo}/contents/${file}`, () => octokit.rest.repos.getContent({ owner: repo.owner, repo: repo.repo, path: file, ref }))).data } catch (error) {
    if (error instanceof RunCancelError && error.code === "RateLimited") throw error
    return unreadable(`could not be read (needs ${CONTENTS})`)
  }
  const content = data !== null && typeof data === "object" && !Array.isArray(data) ? data as { type?: unknown; encoding?: unknown; content?: unknown } : undefined
  if (content?.type !== "file" || content.encoding !== "base64" || typeof content.content !== "string") return unreadable("is not a readable file")
  return parseWorkflowGraph(Buffer.from(content.content, "base64").toString("utf8"))
}

const admit = (run: RunSnapshot, workflow: string, allowed: ReadonlySet<string>, graph?: GraphJob[]) => {
  const expected = `.github/workflows/${workflow}`
  if (run.path.includes("@")) fail("UnsupportedWorkflow", `Run path ${run.path} names a ref, so it came from a reusable or cross-ref call. Only single-file workflows run by push or workflow_dispatch are supported. Nothing was sent.`)
  if (run.path !== expected) fail("WorkflowMismatch", `Run belongs to ${run.path}, not ${expected}. Nothing was sent.`)
  if (!EVENTS.includes(run.event)) fail("UnsupportedEvent", `Run was triggered by ${run.event}. Only ${EVENTS.join(" and ")} runs are supported, where head_sha is the workflow file GitHub executed. Nothing was sent.`)
  if (run.status === "completed") fail("RunCompleted", "Run is already completed. Nothing was sent.")
  const duplicated = [...allowed].filter((name) => run.jobs.filter((job) => job.name === name).length > 1)
  if (duplicated.length) fail("DuplicateJobName", `Allowlisted names match more than one job: ${duplicated.join(", ")}. A name cannot tell them apart. Nothing was sent.`)
  const blocking = blockingJobs(run.jobs, allowed)
  if (blocking.length) fail("JobsOutsideAllowlist", `Jobs outside --allow-job are present and not skipped: ${blocking.map((job) => `${job.name} (${job.status}/${job.conclusion})`).join(", ")}. Cancelling could kill a deploy or skip a restore. Nothing was sent.`)
  const uncountable = graph ? [...allowed].filter((name) => graph.some((job) => job.matrix && job.legs === undefined && job.display !== undefined && name.startsWith(`${job.display} (`))) : []
  if (uncountable.length) fail("UncountableMatrix", `Allowlisted names may be legs of a matrix whose leg count is unknown (include, exclude or an expression): ${uncountable.join(", ")}. An unlisted leg could be starting. Nothing was sent.`)
  const ready = graph ? unlistedReadyJobs(graph, run.jobs) : []
  if (ready.length) fail("UnlistedReadyJob", `Jobs whose needs have all completed are not listed yet: ${ready.join(", ")}. One may be starting now. Nothing was sent; read the run again.`)
}

const cancelRun = async (octokit: GitHubOctokit, repo: RepoRef, runId: number, workflow: string, allowed: ReadonlySet<string>, yes: boolean, logPath: string, actions: string | undefined, contents: string | undefined) => {
  const log = await openAuditLog(logPath)
  const record: Record<string, unknown> = { repo: repo.fullName, run_id: runId, workflow, allow_jobs: [...allowed], outcome: "failed:RunCancelFailed", timestamp: new Date().toISOString(), cli_version: packageInfo.version, cancel_attempted: false }
  try {
    if (actions !== "write" && (yes || actions !== "read")) fail("PermissionDenied", `Installation token lacks ${PERMISSION}. Nothing was read or cancelled.`)
    if (contents !== "read" && contents !== "write") fail("PermissionDenied", `Installation token lacks ${CONTENTS}, needed to read the run's workflow file. Nothing was read or cancelled.`)
    const before = await readRun(octokit, repo, runId)
    Object.assign(record, { head_sha: before.head_sha, attempt: before.attempt, status_before: before.status, jobs_before: before.jobs })
    admit(before, workflow, allowed)
    const graph = await readWorkflow(octokit, repo, `.github/workflows/${workflow}`, before.head_sha)
    admit(before, workflow, allowed, graph)
    if (!yes) { record.outcome = "would-cancel"; return record }
    // GitHub has no conditional cancel. Re-read run and jobs immediately before the POST; a new attempt or a new blocking job refuses.
    const current = await readRun(octokit, repo, runId)
    if (current.attempt !== before.attempt || current.head_sha !== before.head_sha) fail("RunChanged", `Run changed since the first read (attempt ${before.attempt} to ${current.attempt}, head ${before.head_sha} to ${current.head_sha}). Nothing was sent.`)
    admit(current, workflow, allowed, graph)
    const live = current.jobs.filter((job) => job.status !== "completed")
    if (live.length === 0) fail("NothingLive", "No job is live at the pre-cancel read, so the next job may be starting unlisted. Nothing was sent; read the run again.")
    record.cancel_attempted = true
    const root = `/repos/${repo.owner}/${repo.repo}/actions/runs/${runId}`
    await request(`POST ${root}/cancel`, () => octokit.rest.actions.cancelWorkflowRun({ owner: repo.owner, repo: repo.repo, run_id: runId }))
    const targets = new Set(live.map((job) => job.name))
    const known = new Set(current.jobs.map((job) => job.name))
    let last: RunSnapshot | undefined
    try {
      for (let read = 0; read < READBACK.reads; read++) {
        if (read > 0) await sleep(READBACK.intervalMs)
        last = await readRun(octokit, repo, runId, current.attempt)
        if (last.status === "completed") break
      }
    } catch (error) {
      if (error instanceof RunCancelError && error.code === "RateLimited") throw error
      fail("ReadbackMismatch", "Cancel was sent but the run readback failed. Inspect the run; do not resend blindly.")
    }
    record.jobs_after = last?.jobs
    record.status_after = last ? `${last.status}/${last.conclusion}` : "unread"
    const appeared = (last?.jobs ?? []).filter((job) => !known.has(job.name) && !allowed.has(job.name) && !(job.status === "completed" && job.conclusion === "skipped"))
    record.new_jobs_after = appeared.map((job) => `${job.name} (${job.status}/${job.conclusion})`)
    if (appeared.length) fail("NewJobsAfterCancel", `Cancel was sent, and jobs outside --allow-job appeared and were not stopped: ${appeared.map((job) => `${job.name} (${job.status}/${job.conclusion})`).join(", ")}. A job guarded by always() keeps running after a cancel, and a cancelled one may have been stopped mid-step. Inspect the run now.`)
    if (last?.status === "completed" && last.conclusion === "cancelled") { record.outcome = "cancelled"; return record }
    const stopped = last?.jobs.filter((job) => targets.has(job.name)).every((job) => job.status === "completed" && job.conclusion === "cancelled")
    // Jobs guarded by always() can still run after a cancel; the run then completes later. The targets stopping is the cancel taking effect.
    if (last?.status !== "completed" && stopped) { record.outcome = "cancel-accepted"; return record }
    return fail("ReadbackMismatch", `Cancel was sent but the run read back as ${record.status_after}. Inspect the run before retrying.`)
  } catch (error) {
    const typed = error instanceof RunCancelError ? error : new RunCancelError("RunCancelFailed", "Run operation failed. Inspect state before retrying.")
    record.error = { code: typed.code, message: typed.message, ...(typed.resetAt === undefined ? {} : { reset_at: typed.resetAt }) }
    record.outcome = `${REFUSALS.includes(typed.code) ? "refused" : "failed"}:${typed.code}`
    return record
  } finally {
    await log.writeFile(`${JSON.stringify(record)}\n`)
    await log.sync()
    await log.close()
  }
}

export const cancelRunCmd = Command.make("cancel-run", {
  repo: Args.text({ name: "repo" }),
  run: Options.integer("run").pipe(Options.optional),
  workflow: Options.text("workflow").pipe(Options.optional),
  allowJobs: Options.text("allow-job").pipe(Options.repeated),
  log: Options.text("log").pipe(Options.optional),
  dryRun: Options.boolean("dry-run"), yes: Options.boolean("yes"),
}, ({ repo, run, workflow, allowJobs, log, dryRun, yes }) => Effect.gen(function* () {
  const invalid = (code: string, message: string) => Effect.fail(new RunCancelError(code, message))
  const confirmed = yes && !dryRun
  const runId = Option.getOrUndefined(run)
  if (runId === undefined || !Number.isSafeInteger(runId) || runId < 1) return yield* invalid("InvalidRun", "Pass --run with the numeric workflow run id.")
  const file = Option.getOrUndefined(workflow)
  if (!file || !/^[A-Za-z0-9._-]+\.ya?ml$/.test(file)) return yield* invalid("InvalidWorkflow", "Pass --workflow with the run's workflow file name, e.g. ship.yml. The run must belong to it.")
  const allowed = new Set(allowJobs.map((name) => name.trim()).filter(Boolean))
  if (allowed.size === 0) return yield* invalid("InvalidAllowlist", "Pass --allow-job once per job name that may be running when the run is cancelled. There is no cancel-anything form.")
  const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: () => new RunCancelError("InvalidRepository", "Use owner/repo.") })
  const { octokit, token } = yield* createRepoOctokit(repoRef)
  if (isCellPlaceholder(token.token)) return yield* Effect.fail(new GitHubCellError("unsupported", "cancel-run is unsupported in cell mode because permission metadata is unavailable. Explicitly select the direct route to check Actions permissions."))
  const logPath = Option.getOrElse(log, () => path.join(homedir(), ".local/state/shitrat/run-cancels.jsonl"))
  const record = yield* Effect.tryPromise({
    try: () => cancelRun(octokit, repoRef, runId, file, allowed, confirmed, logPath, token.permissions.actions, token.permissions.contents),
    catch: (error) => error instanceof RunCancelError ? error : new RunCancelError("AuditLogFailed", "Audit log could not be opened or appended. Stop and inspect run state and log permissions before retrying."),
  })
  const result = { ...record, dry_run: !confirmed, github_write: record.cancel_attempted === true, actor: "shitratgit[bot]", installation_id: token.installationId, log: logPath }
  const command = `cancel-run ${repoRef.fullName}`
  const actions = [{ command: "get <repo> /repos/<owner>/<repo>/actions/runs/<run>/jobs", description: "Re-read the run's jobs before acting again", params: { repo: { value: repoRef.fullName } } }]
  const outcome = String(record.outcome)
  if (outcome.startsWith("refused") || outcome.startsWith("failed")) {
    process.exitCode = 1
    const error = record.error as { code: string; message: string }
    yield* Console.log(JSON.stringify({ ...failure(command, error.message, error.code, `Inspect the run's jobs and ${PERMISSION}; do not retry blindly.`, actions), result }, null, 2))
  } else yield* Console.log(json(success(command, result, actions)))
}).pipe(Effect.catchAll((error) => Effect.gen(function* () {
  process.exitCode = 1
  const typed = error instanceof RunCancelError || error instanceof GitHubCellError ? error : new RunCancelError("RunCancelFailed", `Authentication or run cancellation failed. Verify repository access and ${PERMISSION}.`)
  yield* Console.log(json(failure(`cancel-run ${repo}`, typed.message, typed.code, `Inspect inputs, run state and ${PERMISSION} before retrying.`, [{ command: "status <repo>", description: "Check App repository access", params: { repo: { value: repo } } }])))
})))).pipe(Command.withDescription("Cancel one started workflow run while only allowlisted jobs are live; dry-run by default, writes require --yes"))
