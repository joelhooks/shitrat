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
const REFUSALS = ["WorkflowMismatch", "RunCompleted", "JobsOutsideAllowlist", "RunChanged", "NothingLive", "DuplicateJobName"]

type Job = { name: string; status: string | null; conclusion: string | null }
type RunSnapshot = { status: string | null; conclusion: string | null; attempt: number; path: string; head_sha: string; jobs: Job[] }
const fail = (code: string, message: string): never => { throw new RunCancelError(code, message) }

const readRun = async (octokit: GitHubOctokit, repo: RepoRef, runId: number): Promise<RunSnapshot> => {
  const root = `/repos/${repo.owner}/${repo.repo}/actions/runs/${runId}`
  const run = (await request(`GET ${root}`, () => octokit.rest.actions.getWorkflowRun({ owner: repo.owner, repo: repo.repo, run_id: runId }))).data
  const attempt = run.run_attempt ?? 1
  const jobs = await request(`GET ${root}/attempts/${attempt}/jobs`, () => octokit.paginate(octokit.rest.actions.listJobsForWorkflowRunAttempt,
    { owner: repo.owner, repo: repo.repo, run_id: runId, attempt_number: attempt, per_page: 100 }))
  return { status: run.status, conclusion: run.conclusion, attempt, path: run.path, head_sha: run.head_sha, jobs: jobs.map((job) => ({ name: job.name, status: job.status, conclusion: job.conclusion })) }
}

export const blockingJobs = (jobs: Job[], allowed: ReadonlySet<string>) =>
  jobs.filter((job) => !allowed.has(job.name) && !(job.status === "completed" && job.conclusion === "skipped"))

const admit = (run: RunSnapshot, workflow: string, allowed: ReadonlySet<string>) => {
  const expected = `.github/workflows/${workflow}`
  if (run.path.split("@")[0] !== expected) fail("WorkflowMismatch", `Run belongs to ${run.path}, not ${expected}. Nothing was sent.`)
  if (run.status === "completed") fail("RunCompleted", "Run is already completed. Nothing was sent.")
  const duplicated = [...allowed].filter((name) => run.jobs.filter((job) => job.name === name).length > 1)
  if (duplicated.length) fail("DuplicateJobName", `Allowlisted names match more than one job: ${duplicated.join(", ")}. A name cannot tell them apart. Nothing was sent.`)
  const blocking = blockingJobs(run.jobs, allowed)
  if (blocking.length) fail("JobsOutsideAllowlist", `Jobs outside --allow-job are present and not skipped: ${blocking.map((job) => `${job.name} (${job.status}/${job.conclusion})`).join(", ")}. Cancelling could kill a deploy or skip a restore. Nothing was sent.`)
}

const cancelRun = async (octokit: GitHubOctokit, repo: RepoRef, runId: number, workflow: string, allowed: ReadonlySet<string>, yes: boolean, logPath: string, actions: string | undefined) => {
  const log = await openAuditLog(logPath)
  const record: Record<string, unknown> = { repo: repo.fullName, run_id: runId, workflow, allow_jobs: [...allowed], outcome: "failed:RunCancelFailed", timestamp: new Date().toISOString(), cli_version: packageInfo.version, cancel_attempted: false }
  try {
    if (actions !== "write" && (yes || actions !== "read")) fail("PermissionDenied", `Installation token lacks ${PERMISSION}. Nothing was read or cancelled.`)
    const before = await readRun(octokit, repo, runId)
    Object.assign(record, { head_sha: before.head_sha, attempt: before.attempt, status_before: before.status, jobs_before: before.jobs })
    admit(before, workflow, allowed)
    if (!yes) { record.outcome = "would-cancel"; return record }
    // GitHub has no conditional cancel. Re-read run and jobs immediately before the POST; a new attempt or a new blocking job refuses.
    const current = await readRun(octokit, repo, runId)
    if (current.attempt !== before.attempt) fail("RunChanged", `Run moved from attempt ${before.attempt} to ${current.attempt} since the first read. Nothing was sent.`)
    admit(current, workflow, allowed)
    // A gate job that finished since the first read can have dependents GitHub has not listed yet, such as a deploy about to start.
    const wasLive = new Set(before.jobs.filter((job) => job.status !== "completed").map((job) => job.name))
    const progressed = current.jobs.filter((job) => wasLive.has(job.name) && job.status === "completed" && job.conclusion !== "skipped" && job.conclusion !== "cancelled")
    if (progressed.length) fail("RunChanged", `Jobs finished since the first read: ${progressed.map((job) => `${job.name} (${job.conclusion})`).join(", ")}. Jobs that depend on them may start but not be listed yet. Nothing was sent.`)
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
        last = await readRun(octokit, repo, runId)
        if (last.status === "completed") break
      }
    } catch (error) {
      if (error instanceof RunCancelError && error.code === "RateLimited") throw error
      fail("ReadbackMismatch", "Cancel was sent but the run readback failed. Inspect the run; do not resend blindly.")
    }
    record.jobs_after = last?.jobs
    record.status_after = last ? `${last.status}/${last.conclusion}` : "unread"
    const appeared = (last?.jobs ?? []).filter((job) => !known.has(job.name) && !allowed.has(job.name) && !(job.status === "completed" && (job.conclusion === "skipped" || job.conclusion === "cancelled")))
    record.new_jobs_after = appeared.map((job) => `${job.name} (${job.status}/${job.conclusion})`)
    if (appeared.length) fail("NewJobsAfterCancel", `Cancel was sent, and jobs outside --allow-job appeared and were not stopped: ${appeared.map((job) => `${job.name} (${job.status}/${job.conclusion})`).join(", ")}. A job guarded by always() keeps running after a cancel. Inspect the run now.`)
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
    try: () => cancelRun(octokit, repoRef, runId, file, allowed, confirmed, logPath, token.permissions.actions),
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
