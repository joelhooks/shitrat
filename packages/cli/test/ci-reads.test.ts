import { Octokit } from "@octokit/rest"
import { describe, expect, test } from "bun:test"
import {
  ACTIONS_READ_MISSING,
  advanceLockRef,
  CiReadError,
  createCommitObject,
  createLockRef,
  dispatchWorkflow,
  DispatchUnconfirmedError,
  parseDispatchInputs,
  readChecks,
  readJobLog,
  readPullRequestStatus,
  readRepoPath,
  rerunWorkflowRun,
  setWorkflowState,
} from "../src/ci-reads.js"

const ref = { owner: "o", repo: "r" }
const SHA = "0123456789abcdef0123456789abcdef01234567"
const API = "https://api.github.com"

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> }

// A GitHub stand-in at the fetch boundary: routes match method, path and the query octokit sends.
const github = (routes: Record<string, Reply | ((init?: RequestInit) => Reply)>) => {
  const requests: string[] = []
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
    const key = `${init?.method ?? "GET"} ${url.pathname}${url.search}`
    requests.push(key)
    const route = routes[key]
    const reply = (typeof route === "function" ? route(init) : route) ?? { status: 404, body: { message: "Not Found" } }
    const headers = { "x-ratelimit-remaining": "4999", ...reply.headers }
    const response =
      reply.text !== undefined
        ? new Response(reply.text, { status: reply.status ?? 200, headers: { "content-type": "text/plain", ...headers } })
        : new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json", ...headers } })
    // Real fetch sets url; octokit's paginator parses it.
    Object.defineProperty(response, "url", { value: url.href })
    return response
  }
  const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  return { octokit: new Octokit({ request: { fetch }, log: quiet }), requests }
}

const nextPage = (path: string) => ({ link: `<${API}${path}>; rel="next"` })

const checkRun = (id: number, name: string, status: string, conclusion: string | null, app = "github-actions") => ({
  id,
  name,
  status,
  conclusion,
  html_url: `https://github.com/o/r/runs/${id}`,
  app: { slug: app },
})

const combined = (statuses: { context: string; state: string }[], totalCount = statuses.length, state = "success") => ({
  sha: SHA,
  state,
  total_count: totalCount,
  url: `${API}/repos/o/r/commits/${SHA}/status`,
  statuses: statuses.map((status) => ({ ...status, description: `${status.context} said ${status.state}`, target_url: null })),
})

const checksRoutes = (runs: ReturnType<typeof checkRun>[], statuses: { context: string; state: string }[] = [], sha = SHA): Record<string, Reply> => ({
  [`GET /repos/o/r/commits/${sha}/check-runs?per_page=100`]: { body: { total_count: runs.length, check_runs: runs } },
  [`GET /repos/o/r/commits/${sha}/status?per_page=100&page=1`]: { body: combined(statuses) },
})

const forbidden: Reply = { status: 403, body: { message: "Resource not accessible by integration" } }

describe("checks", () => {
  test("reads check runs and the combined status and summarizes them", async () => {
    const gh = github(
      checksRoutes(
        [checkRun(1, "build", "completed", "success"), checkRun(2, "test", "completed", "failure"), checkRun(3, "e2e", "in_progress", null)],
        [{ context: "gavel/hold", state: "success" }],
      ),
    )
    const result = await readChecks(gh.octokit, ref, SHA)
    expect(result.sha).toBe(SHA)
    expect(result.check_runs).toEqual([
      { id: 1, name: "build", status: "completed", conclusion: "success", html_url: "https://github.com/o/r/runs/1", app: "github-actions" },
      { id: 2, name: "test", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/runs/2", app: "github-actions" },
      { id: 3, name: "e2e", status: "in_progress", conclusion: null, html_url: "https://github.com/o/r/runs/3", app: "github-actions" },
    ])
    expect(result.combined_status).toEqual({
      state: "success",
      total: 1,
      statuses: [{ context: "gavel/hold", state: "success", description: "gavel/hold said success", target_url: null }],
    })
    expect(result.summary).toEqual({
      verdict: "failure",
      total: 4,
      check_runs_by_conclusion: { success: 1, failure: 1, in_progress: 1 },
      statuses_by_state: { success: 1 },
      failing: ["test"],
      pending: ["e2e"],
    })
  })

  test("follows every page of check runs and statuses", async () => {
    const runs = Array.from({ length: 101 }, (_, index) => checkRun(index + 1, `job-${index + 1}`, "completed", "success"))
    const statuses = Array.from({ length: 101 }, (_, index) => ({ context: `ctx-${index + 1}`, state: index === 100 ? "error" : "success" }))
    const gh = github({
      [`GET /repos/o/r/commits/${SHA}/check-runs?per_page=100`]: {
        body: { total_count: 101, check_runs: runs.slice(0, 100) },
        headers: nextPage(`/repos/o/r/commits/${SHA}/check-runs?per_page=100&page=2`),
      },
      [`GET /repos/o/r/commits/${SHA}/check-runs?per_page=100&page=2`]: { body: { total_count: 101, check_runs: runs.slice(100) } },
      [`GET /repos/o/r/commits/${SHA}/status?per_page=100&page=1`]: { body: combined(statuses.slice(0, 100), 101, "failure") },
      [`GET /repos/o/r/commits/${SHA}/status?per_page=100&page=2`]: { body: combined(statuses.slice(100), 101, "failure") },
    })
    const result = await readChecks(gh.octokit, ref, SHA)
    expect(result.check_runs).toHaveLength(101)
    expect(result.check_runs.at(-1)?.name).toBe("job-101")
    expect(result.combined_status.total).toBe(101)
    expect(result.summary).toMatchObject({ verdict: "failure", total: 202, failing: ["ctx-101"] })
  })

  test("a commit with nothing reported has verdict none, not GitHub's empty pending", async () => {
    const gh = github({
      [`GET /repos/o/r/commits/${SHA}/check-runs?per_page=100`]: { body: { total_count: 0, check_runs: [] } },
      [`GET /repos/o/r/commits/${SHA}/status?per_page=100&page=1`]: { body: combined([], 0, "pending") },
    })
    expect((await readChecks(gh.octokit, ref, SHA)).summary.verdict).toBe("none")
  })

  test("an unknown sha is a typed NOT_FOUND", async () => {
    const gh = github({})
    const error = await readChecks(gh.octokit, ref, "deadbeef").catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CiReadError)
    expect(error).toMatchObject({ code: "NOT_FOUND", status: 404 })
    expect((error as Error).message).toContain("deadbeef is not a commit, branch or tag in o/r")
  })

  test("GitHub's 422 for a sha with no commit is NOT_FOUND too", async () => {
    const gh = github({
      "GET /repos/o/r/commits/deadbeef/check-runs?per_page=100": { status: 422, body: { message: "No commit found for SHA: deadbeef" } },
    })
    await expect(readChecks(gh.octokit, ref, "deadbeef")).rejects.toMatchObject({ code: "NOT_FOUND", status: 422 })
  })

  test("a 403 with no rate limit left is RATE_LIMITED, not a permission problem", async () => {
    const gh = github({
      [`GET /repos/o/r/commits/${SHA}/check-runs?per_page=100`]: {
        status: 403,
        body: { message: "API rate limit exceeded for installation" },
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1791244800" },
      },
    })
    await expect(readChecks(gh.octokit, ref, SHA)).rejects.toMatchObject({ code: "RATE_LIMITED", status: 403 })
  })

  test("a 403 permission refusal is PERMISSION_DENIED", async () => {
    const gh = github({ [`GET /repos/o/r/commits/${SHA}/check-runs?per_page=100`]: forbidden })
    await expect(readChecks(gh.octokit, ref, SHA)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })
})

const pull = {
  number: 7,
  html_url: "https://github.com/o/r/pull/7",
  title: "feat: things",
  state: "open",
  merged: false,
  draft: false,
  mergeable: true,
  mergeable_state: "blocked",
  head: { sha: SHA, ref: "worker/things" },
  base: { ref: "main" },
  labels: [{ name: "NO MERGE" }, { name: "ready" }],
}

describe("pr-status", () => {
  test("reads the pull request and summarizes checks on its head sha", async () => {
    const gh = github({
      "GET /repos/o/r/pulls/7": { body: pull },
      ...checksRoutes(
        [checkRun(11, "build", "completed", "success"), checkRun(12, "test", "completed", "timed_out"), checkRun(13, "lint", "completed", "skipped")],
        [{ context: "gavel/hold", state: "failure" }],
      ),
    })
    const result = await readPullRequestStatus(gh.octokit, ref, 7)
    expect(result).toMatchObject({
      number: 7,
      draft: false,
      mergeable: true,
      mergeable_state: "blocked",
      head: { sha: SHA, ref: "worker/things" },
      labels: ["NO MERGE", "ready"],
      checks: {
        sha: SHA,
        verdict: "failure",
        check_runs_by_conclusion: { success: 1, timed_out: 1, skipped: 1 },
        failing: ["test", "gavel/hold"],
        failing_runs: [{ id: 12, name: "test", conclusion: "timed_out", html_url: "https://github.com/o/r/runs/12", app: "github-actions" }],
      },
    })
    expect(gh.requests[0]).toBe("GET /repos/o/r/pulls/7")
  })

  test("reports mergeable null while GitHub is still computing it", async () => {
    const gh = github({ "GET /repos/o/r/pulls/7": { body: { ...pull, mergeable: null, mergeable_state: "unknown" } }, ...checksRoutes([]) })
    expect(await readPullRequestStatus(gh.octokit, ref, 7)).toMatchObject({ mergeable: null, checks: { verdict: "none" } })
  })

  test("a missing pull request is a typed NOT_FOUND", async () => {
    const gh = github({})
    await expect(readPullRequestStatus(gh.octokit, ref, 404)).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringContaining("Pull request #404 does not exist in o/r"),
    })
  })
})

const job = {
  id: 9,
  run_id: 5,
  name: "test",
  status: "completed",
  conclusion: "failure",
  html_url: "https://github.com/o/r/actions/runs/5/job/9",
  head_sha: SHA,
  steps: [
    { number: 1, name: "checkout", status: "completed", conclusion: "success" },
    { number: 2, name: "pnpm test", status: "completed", conclusion: "failure" },
  ],
}

describe("run-log", () => {
  test("reads the job and the tail of its log", async () => {
    const gh = github({
      "GET /repos/o/r/actions/jobs/9": { body: job },
      "GET /repos/o/r/actions/jobs/9/logs": { text: "line 1\nline 2\nline 3\nline 4\n" },
    })
    const result = await readJobLog(gh.octokit, ref, 9, 2)
    expect(result).toMatchObject({
      job_id: 9,
      run_id: 5,
      conclusion: "failure",
      failed_steps: [{ number: 2, name: "pnpm test", conclusion: "failure" }],
      total_lines: 4,
      returned_lines: 2,
      truncated: true,
      log: "line 3\nline 4",
    })
  })

  test("--tail 0 returns the whole log", async () => {
    const gh = github({
      "GET /repos/o/r/actions/jobs/9": { body: job },
      "GET /repos/o/r/actions/jobs/9/logs": { text: "a\nb" },
    })
    expect(await readJobLog(gh.octokit, ref, 9, 0)).toMatchObject({ log: "a\nb", truncated: false, total_lines: 2 })
  })

  test("a 403 says the app needs Actions: read, and nothing else is tried", async () => {
    const gh = github({ "GET /repos/o/r/actions/jobs/9": forbidden })
    const error = await readJobLog(gh.octokit, ref, 9, 300).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: "PERMISSION_DENIED", status: 403 })
    expect((error as Error).message).toStartWith(ACTIONS_READ_MISSING)
    expect(gh.requests).toEqual(["GET /repos/o/r/actions/jobs/9"])
  })

  test("a 403 on the log download itself is the same permission error", async () => {
    const gh = github({ "GET /repos/o/r/actions/jobs/9": { body: job }, "GET /repos/o/r/actions/jobs/9/logs": forbidden })
    await expect(readJobLog(gh.octokit, ref, 9, 300)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: expect.stringContaining(ACTIONS_READ_MISSING),
    })
  })

  test("an unknown job is a typed NOT_FOUND", async () => {
    const gh = github({})
    await expect(readJobLog(gh.octokit, ref, 404, 300)).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  test.each([
    ["a non-positive job id", 0, 300],
    ["a negative tail", 9, -1],
  ])("refuses %s before calling GitHub", async (_name, jobId, tail) => {
    const gh = github({})
    await expect(readJobLog(gh.octokit, ref, jobId, tail)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    expect(gh.requests).toEqual([])
  })
})

const workflowRun = (overrides: Record<string, unknown> = {}) => ({
  id: 5,
  name: "CI",
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
  head_sha: SHA,
  head_branch: "main",
  html_url: "https://github.com/o/r/actions/runs/5",
  ...overrides,
})

// GitHub after it accepts a rerun: reads show the old attempt `lag` more times, then a queued second attempt.
const rerunnable = (endpoint: "rerun" | "rerun-failed-jobs", lag = 0) => {
  let rerun = false
  let staleReadsLeft = lag
  const stale = () => {
    staleReadsLeft -= 1
    return { body: workflowRun({ status: "queued", conclusion: null }) }
  }
  return github({
    "GET /repos/o/r/actions/runs/5": () =>
      !rerun ? { body: workflowRun() } : staleReadsLeft > 0 ? stale() : { body: workflowRun({ status: "queued", conclusion: null, run_attempt: 2 }) },
    [`POST /repos/o/r/actions/runs/5/${endpoint}`]: () => {
      rerun = true
      return { status: 201, body: {} }
    },
  })
}

const noWait = () => {
  const sleeps: number[] = []
  return { polling: { reads: 5, intervalMs: 2000, sleep: async (ms: number) => void sleeps.push(ms) }, sleeps }
}

describe("rerun", () => {
  test("reruns the whole run and reports the attempt GitHub reads back", async () => {
    const gh = rerunnable("rerun")
    const result = await rerunWorkflowRun(gh.octokit, ref, 5, "all", false, noWait().polling)
    expect(gh.requests).toEqual(["GET /repos/o/r/actions/runs/5", "POST /repos/o/r/actions/runs/5/rerun", "GET /repos/o/r/actions/runs/5"])
    expect(result).toMatchObject({
      mode: "all",
      changed: true,
      github_status: 201,
      attempt_confirmed: true,
      readback_reads: 1,
      before: { run_id: 5, status: "completed", conclusion: "failure", run_attempt: 1 },
      after: { status: "queued", conclusion: null, run_attempt: 2 },
    })
  })

  test("--failed uses the rerun-failed-jobs endpoint", async () => {
    const gh = rerunnable("rerun-failed-jobs")
    const result = await rerunWorkflowRun(gh.octokit, ref, 5, "failed", false, noWait().polling)
    expect(gh.requests).toContain("POST /repos/o/r/actions/runs/5/rerun-failed-jobs")
    expect(result).toMatchObject({ mode: "failed", changed: true, after: { run_attempt: 2 } })
  })

  test("keeps reading until GitHub shows the new attempt: confirmed on the third read", async () => {
    const gh = rerunnable("rerun-failed-jobs", 2)
    const wait = noWait()
    const result = await rerunWorkflowRun(gh.octokit, ref, 5, "failed", false, wait.polling)
    expect(result).toMatchObject({ attempt_confirmed: true, readback_reads: 3, after: { run_attempt: 2 } })
    expect(wait.sleeps).toEqual([2000, 2000])
  })

  test("never reports a stale attempt as confirmed: unconfirmed at the timeout, with the last attempt seen", async () => {
    const gh = rerunnable("rerun-failed-jobs", 99)
    const wait = noWait()
    const result = await rerunWorkflowRun(gh.octokit, ref, 5, "failed", false, wait.polling)
    expect(result).toMatchObject({ changed: true, github_status: 201, attempt_confirmed: false, readback_reads: 5, after: { status: "queued", run_attempt: 1 } })
    expect(wait.sleeps).toEqual([2000, 2000, 2000, 2000])
    expect(gh.requests.filter((request) => request === "GET /repos/o/r/actions/runs/5")).toHaveLength(6)
  })

  test("a dry run reads the run and writes nothing", async () => {
    const gh = rerunnable("rerun")
    const result = await rerunWorkflowRun(gh.octokit, ref, 5, "all", true)
    expect(gh.requests).toEqual(["GET /repos/o/r/actions/runs/5"])
    expect(result).toMatchObject({ changed: false, after: { run_attempt: 1 } })
  })

  test("a refused rerun is PERMISSION_DENIED with GitHub's reason, not success", async () => {
    const gh = github({
      "GET /repos/o/r/actions/runs/5": { body: workflowRun() },
      "POST /repos/o/r/actions/runs/5/rerun": { status: 403, body: { message: "Unable to re-run this workflow run because it was created over a month ago" } },
    })
    const error = await rerunWorkflowRun(gh.octokit, ref, 5, "all", false).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: "PERMISSION_DENIED", status: 403 })
    expect((error as Error).message).toContain("created over a month ago")
    expect(gh.requests).toEqual(["GET /repos/o/r/actions/runs/5", "POST /repos/o/r/actions/runs/5/rerun"])
  })

  test("a run that is still going is a typed CONFLICT", async () => {
    const gh = github({
      "GET /repos/o/r/actions/runs/5": { body: workflowRun({ status: "in_progress", conclusion: null }) },
      "POST /repos/o/r/actions/runs/5/rerun-failed-jobs": { status: 409, body: { message: "This workflow is already running" } },
    })
    await expect(rerunWorkflowRun(gh.octokit, ref, 5, "failed", false)).rejects.toMatchObject({ code: "CONFLICT", status: 409 })
  })

  test("an unknown run is a typed NOT_FOUND and nothing is posted", async () => {
    const gh = github({})
    await expect(rerunWorkflowRun(gh.octokit, ref, 404, "all", false)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(gh.requests).toEqual(["GET /repos/o/r/actions/runs/404"])
  })

  test("refuses a non-positive run id before calling GitHub", async () => {
    const gh = github({})
    await expect(rerunWorkflowRun(gh.octokit, ref, 0, "all", false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    expect(gh.requests).toEqual([])
  })
})

const probeWorkflow = (state = "active") => ({ id: 77, name: "Probe", path: ".github/workflows/probe.yml", state })

// A dispatchable repo: the workflow and main's commit read back; `dispatch` answers the POST and records its body.
const dispatchable = (dispatch: Reply | (() => Reply), state = "active", runRead: Reply = { body: workflowRun({ id: 91, name: "Probe", status: "queued", conclusion: null }) }) => {
  const bodies: unknown[] = []
  const gh = github({
    "GET /repos/o/r/actions/workflows/probe.yml": { body: probeWorkflow(state) },
    "GET /repos/o/r/commits/main": { body: { sha: SHA } },
    "GET /repos/o/r/commits/nope": { status: 422, body: { message: "No commit found for SHA: nope" } },
    "POST /repos/o/r/actions/workflows/77/dispatches": (init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return typeof dispatch === "function" ? dispatch() : dispatch
    },
    "GET /repos/o/r/actions/runs/91": runRead,
  })
  return { ...gh, bodies }
}

describe("dispatch", () => {
  test("the preview reads the workflow and the ref's commit and posts nothing", async () => {
    const gh = dispatchable({ status: 204 })
    const result = await dispatchWorkflow(gh.octokit, ref, "probe.yml", "main", {}, true)
    expect(gh.requests).toEqual(["GET /repos/o/r/actions/workflows/probe.yml", "GET /repos/o/r/commits/main"])
    expect(result).toMatchObject({ changed: false, workflow_id: 77, path: ".github/workflows/probe.yml", ref: "main", ref_sha: SHA, run: null })
  })

  test("--yes posts one dispatch on the ref and reads back the run GitHub returns", async () => {
    const gh = dispatchable({ status: 200, body: { workflow_run_id: 91, run_url: `${API}/repos/o/r/actions/runs/91` } })
    const result = await dispatchWorkflow(gh.octokit, ref, "probe.yml", "main", { mode: "check" }, false)
    expect(gh.bodies).toEqual([{ ref: "main", inputs: { mode: "check" }, return_run_details: true }])
    expect(gh.requests.filter((request) => request.startsWith("POST"))).toEqual(["POST /repos/o/r/actions/workflows/77/dispatches"])
    expect(result).toMatchObject({ changed: true, github_status: 200, run: { run_id: 91, status: "queued", head_sha: SHA } })
  })

  test("an accepted dispatch without run details reports no run instead of guessing one", async () => {
    const gh = dispatchable({ status: 204 })
    const result = await dispatchWorkflow(gh.octokit, ref, "probe.yml", "main", {}, false)
    expect(result).toMatchObject({ changed: true, github_status: 204, run: null })
    expect(gh.requests).not.toContain("GET /repos/o/r/actions/runs/91")
  })

  test("a workflow without a workflow_dispatch trigger is a typed INVALID_INPUT", async () => {
    const gh = dispatchable({ status: 422, body: { message: "Workflow does not have 'workflow_dispatch' trigger" } })
    const error = await dispatchWorkflow(gh.octokit, ref, "probe.yml", "main", {}, false).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: "INVALID_INPUT", status: 422 })
    expect((error as Error).message).toContain("workflow_dispatch")
  })

  test("a missing Actions: write is a typed PERMISSION_DENIED", async () => {
    const gh = dispatchable(forbidden)
    await expect(dispatchWorkflow(gh.octokit, ref, "probe.yml", "main", {}, false)).rejects.toMatchObject({ code: "PERMISSION_DENIED", status: 403 })
  })

  test("a disabled workflow is refused before posting", async () => {
    const gh = dispatchable({ status: 204 }, "disabled_manually")
    await expect(dispatchWorkflow(gh.octokit, ref, "probe.yml", "main", {}, false)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(gh.bodies).toEqual([])
  })

  test("an unknown ref, which GitHub answers with 422, is a typed NOT_FOUND naming the ref and nothing is posted", async () => {
    const gh = dispatchable({ status: 204 })
    const error = await dispatchWorkflow(gh.octokit, ref, "probe.yml", "nope", {}, false).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: "NOT_FOUND", status: 422 })
    expect((error as Error).message).toContain("Ref nope")
    expect(gh.bodies).toEqual([])
  })

  test("a failed readback after an accepted dispatch still reports the run id and never throws", async () => {
    const gh = dispatchable({ status: 200, body: { workflow_run_id: 91 } }, "active", { status: 404, body: { message: "Not Found" } })
    const result = await dispatchWorkflow(gh.octokit, ref, "probe.yml", "main", {}, false)
    expect(result).toMatchObject({ changed: true, run_id: 91, run: null })
    expect(result.changed && result.readback_error).toBeTruthy()
    expect(gh.bodies).toHaveLength(1)
  })

  test.each([
    ["a 502", (): Reply => ({ status: 502, body: { message: "Bad Gateway" } })],
    [
      "a dropped connection",
      (): Reply => {
        throw new TypeError("socket hang up")
      },
    ],
  ])("%s after the POST is DISPATCH_UNCONFIRMED, says a run may exist, and posts once", async (_name, reply) => {
    const gh = dispatchable(reply)
    const error = await dispatchWorkflow(gh.octokit, ref, "probe.yml", "main", {}, false).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DispatchUnconfirmedError)
    expect(error).toMatchObject({ code: "DISPATCH_UNCONFIRMED", target: { ref_sha: SHA, changed: "unknown" } })
    expect((error as Error).message).toContain("may have started a run")
    expect(gh.bodies).toHaveLength(1)
  })

  test.each([
    ["a path instead of a file name", ".github/workflows/probe.yml", "main"],
    ["an empty ref", "probe.yml", " "],
  ])("refuses %s before calling GitHub", async (_name, workflow, gitRef) => {
    const gh = dispatchable({ status: 204 })
    await expect(dispatchWorkflow(gh.octokit, ref, workflow, gitRef, {}, false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    expect(gh.requests).toEqual([])
  })

  test("inputs parse as key=value, keeping later = signs in the value", () => {
    expect(parseDispatchInputs(["mode=check", "expr=a=b", "empty="])).toEqual({ mode: "check", expr: "a=b", empty: "" })
  })

  test.each([["no =", ["mode"]], ["an empty key", ["=x"]], ["a repeated key", ["a=1", "a=2"]]])("refuses inputs with %s", (_name, pairs) => {
    expect(() => parseDispatchInputs(pairs)).toThrow(CiReadError)
  })
})

describe("get", () => {
  test("reads one path under the named repository and returns GitHub's body and status", async () => {
    const gh = github({ "GET /repos/o/r/actions/workflows/ship.yml/runs?status=queued": { body: { total_count: 0, workflow_runs: [] } } })
    const result = await readRepoPath(gh.octokit, ref, "/repos/o/r/actions/workflows/ship.yml/runs?status=queued")
    expect(result).toEqual({ path: "/repos/o/r/actions/workflows/ship.yml/runs?status=queued", github_status: 200, data: { total_count: 0, workflow_runs: [] } })
  })

  test("a missing path is NOT_FOUND, so a caller can tell absence from failure", async () => {
    const gh = github({})
    await expect(readRepoPath(gh.octokit, ref, "/repos/o/r/contents/.github/ship/cd-enabled?ref=main")).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 })
  })

  test("a 403 is PERMISSION_DENIED, never an empty answer", async () => {
    const gh = github({ "GET /repos/o/r/actions/variables/DROVR_CD": { status: 403, body: { message: "Resource not accessible by integration" } } })
    await expect(readRepoPath(gh.octokit, ref, "/repos/o/r/actions/variables/DROVR_CD")).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })

  test.each([
    ["another repository", "/repos/o/other/actions/runs"],
    ["another owner", "/repos/x/r/actions/runs"],
    ["a path outside /repos", "/user/installations"],
    ["a parent segment", "/repos/o/r/../other/actions"],
    ["an encoded parent segment", "/repos/o/r/%2e%2e/other"],
    ["an encoded slash", "/repos/o/r/contents%2f..%2fx"],
    ["an empty segment", "/repos/o/r//actions"],
    ["a template brace", "/repos/o/r/actions/{id}"],
    ["a full URL", "https://api.github.com/repos/o/r"],
    ["a colon in the query, which Octokit would rewrite", "/repos/o/r/actions/runs?created=2026-12-01T00:00:00Z"],
  ])("refuses %s before any request", async (_name, path) => {
    const gh = github({})
    await expect(readRepoPath(gh.octokit, ref, path)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    expect(gh.requests).toEqual([])
  })

  test.each([
    ["a dot repository, which normalises to the owner's other repositories", { owner: "o", repo: "." }, "/repos/o/./actions/runs"],
    ["a dot-dot repository, which normalises to another owner", { owner: "o", repo: ".." }, "/repos/o/../x/actions/runs"],
    ["a dot owner", { owner: ".", repo: "r" }, "/repos/./r/actions/runs"],
    ["a dot-dot owner", { owner: "..", repo: "r" }, "/repos/../r/actions/runs"],
  ])("refuses %s even when it names itself", async (_name, named, path) => {
    const gh = github({})
    await expect(readRepoPath(gh.octokit, named, path)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    expect(gh.requests).toEqual([])
  })
})

describe("workflow-state", () => {
  const shipWorkflow = (state: string) => ({ id: 55, name: "Ship", path: ".github/workflows/ship.yml", state })
  const switchable = (states: string[], write: Reply = { status: 204 }) => {
    const reads = [...states]
    return github({
      "GET /repos/o/r/actions/workflows/ship.yml": () => ({ body: shipWorkflow(reads.shift() ?? "unknown") }),
      "GET /repos/o/r/actions/workflows/55": () => ({ body: shipWorkflow(reads.shift() ?? "unknown") }),
      "PUT /repos/o/r/actions/workflows/55/disable": write,
      "PUT /repos/o/r/actions/workflows/55/enable": write,
    })
  }

  test("previews by default: reads the state and writes nothing", async () => {
    const gh = switchable(["active"])
    expect(await setWorkflowState(gh.octokit, ref, "ship.yml", "disable", true)).toMatchObject({ changed: false, state: "active", would_set: "disabled_manually" })
    expect(gh.requests).toEqual(["GET /repos/o/r/actions/workflows/ship.yml"])
  })

  test("disables once and reports GitHub's read-back state", async () => {
    const gh = switchable(["active", "disabled_manually"])
    expect(await setWorkflowState(gh.octokit, ref, "ship.yml", "disable", false)).toMatchObject({ changed: true, state_before: "active", state: "disabled_manually" })
    expect(gh.requests.filter((request) => request.startsWith("PUT"))).toEqual(["PUT /repos/o/r/actions/workflows/55/disable"])
  })

  test("enables a disabled workflow and reads it back active", async () => {
    const gh = switchable(["disabled_manually", "active"])
    expect(await setWorkflowState(gh.octokit, ref, "ship.yml", "enable", false)).toMatchObject({ changed: true, state: "active" })
    expect(gh.requests.filter((request) => request.startsWith("PUT"))).toEqual(["PUT /repos/o/r/actions/workflows/55/enable"])
  })

  test.each([
    ["disable", "disabled_manually"],
    ["disable", "disabled_inactivity"],
    ["enable", "active"],
  ] as const)("%s on a workflow already %s writes nothing", async (action, state) => {
    const gh = switchable([state])
    expect(await setWorkflowState(gh.octokit, ref, "ship.yml", action, false)).toMatchObject({ changed: false, state })
    expect(gh.requests.some((request) => request.startsWith("PUT"))).toBe(false)
  })

  test("a write GitHub accepts but does not show is a failure, not a success", async () => {
    const gh = switchable(["active", "active"])
    await expect(setWorkflowState(gh.octokit, ref, "ship.yml", "disable", false)).rejects.toMatchObject({ code: "GITHUB_ERROR" })
  })

  test("a 403 on the write is PERMISSION_DENIED", async () => {
    const gh = switchable(["active"], { status: 403, body: { message: "Resource not accessible by integration" } })
    await expect(setWorkflowState(gh.octokit, ref, "ship.yml", "disable", false)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })

  test("an unknown workflow is NOT_FOUND and nothing is written", async () => {
    const gh = github({})
    await expect(setWorkflowState(gh.octokit, ref, "nope.yml", "disable", false)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(gh.requests.some((request) => request.startsWith("PUT"))).toBe(false)
  })

  test.each([
    ["a dot repository", { owner: "o", repo: "." }],
    ["a dot-dot repository", { owner: "o", repo: ".." }],
    ["a dot-dot owner", { owner: "..", repo: "r" }],
  ])("refuses %s before any request", async (_name, named) => {
    const gh = github({})
    await expect(setWorkflowState(gh.octokit, named, "ship.yml", "disable", false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    await expect(dispatchWorkflow(gh.octokit, named, "probe.yml", "main", {}, false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    expect(gh.requests).toEqual([])
  })

  test.each([".github/workflows/ship.yml", ".", "..", " "])("%p instead of a file name is refused before any request", async (workflow) => {
    const gh = github({})
    await expect(setWorkflowState(gh.octokit, ref, workflow, "disable", false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    expect(gh.requests).toEqual([])
  })
})

describe("lock refs", () => {
  const LOCK = "refs/drovr/deploy-lock"
  const TREE = "f".repeat(40)
  const A = "a".repeat(40)
  const B = "b".repeat(40)
  const C = "c".repeat(40)

  // A ref store with GitHub's rules: create refuses an existing ref, and a non-forced update refuses unless the new sha descends from the current one.
  type Fault = { status: number; message: string; landed: boolean }
  const lockRepo = (start: string | null, ancestry: Record<string, string>, faults: { post?: Fault; patch?: Fault; read?: () => string | null } = {}) => {
    let head = start
    const messages: string[] = []
    const fault = (f: Fault | undefined, write: () => void) => {
      if (f === undefined) return undefined
      if (f.landed) write()
      return { status: f.status, body: { message: f.message } }
    }
    const descends = (sha: string, from: string) => {
      for (let at: string | undefined = sha; at !== undefined; at = ancestry[at]) if (at === from) return true
      return false
    }
    return {
      head: () => head,
      messages,
      gh: github({
        "GET /repos/o/r/git/ref/drovr%2Fdeploy-lock": () => {
          const seen = faults.read === undefined ? head : faults.read()
          return seen === null ? { status: 404, body: { message: "Not Found" } } : { body: { ref: LOCK, object: { sha: seen, type: "commit" } } }
        },
        "POST /repos/o/r/git/refs": (init) => {
          const body = JSON.parse(String(init?.body)) as { ref: string; sha: string }
          if (head !== null) return { status: 422, body: { message: "Reference already exists" } }
          const failed = fault(faults.post, () => {
            head = body.sha
          })
          if (failed !== undefined) return failed
          head = body.sha
          return { status: 201, body: { ref: body.ref, object: { sha: body.sha } } }
        },
        "PATCH /repos/o/r/git/refs/drovr%2Fdeploy-lock": (init) => {
          const body = JSON.parse(String(init?.body)) as { sha: string; force: boolean }
          if (body.force !== false) return { status: 500, body: { message: "test refuses a forced update" } }
          if (head === null) return { status: 422, body: { message: "Reference does not exist" } }
          if (!descends(body.sha, head)) return { status: 422, body: { message: "Update is not a fast forward" } }
          const failed = fault(faults.patch, () => {
            head = body.sha
          })
          if (failed !== undefined) return failed
          head = body.sha
          return { body: { ref: LOCK, object: { sha: body.sha } } }
        },
        "POST /repos/o/r/git/commits": (init) => {
          const body = JSON.parse(String(init?.body)) as { tree: string; parents: string[]; message: string }
          messages.push(body.message)
          return { status: 201, body: { sha: C, tree: { sha: body.tree }, parents: body.parents.map((sha) => ({ sha })), message: body.message } }
        },
      }),
    }
  }

  test("creates a lock ref where none exists and reads it back", async () => {
    const repo = lockRepo(null, {})
    expect(await createLockRef(repo.gh.octokit, ref, LOCK, A, false)).toMatchObject({ changed: true, sha: A, readback_sha: A })
  })

  test("a second create is CONFLICT and leaves the holder's ref alone", async () => {
    const repo = lockRepo(A, {})
    await expect(createLockRef(repo.gh.octokit, ref, LOCK, B, false)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(repo.head()).toBe(A)
  })

  test("two takeovers built on the same read cannot both win", async () => {
    const repo = lockRepo(A, { [B]: A, [C]: A })
    expect(await advanceLockRef(repo.gh.octokit, ref, LOCK, B, false)).toMatchObject({ changed: true, before_sha: A, readback_sha: B })
    await expect(advanceLockRef(repo.gh.octokit, ref, LOCK, C, false)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(repo.head()).toBe(B)
  })

  test("advance never forces and refuses a missing ref as NOT_FOUND", async () => {
    const repo = lockRepo(null, {})
    await expect(advanceLockRef(repo.gh.octokit, ref, LOCK, B, false)).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect(repo.gh.requests.some((request) => request.startsWith("PATCH"))).toBe(false)
  })

  test("previews write nothing", async () => {
    const repo = lockRepo(A, { [B]: A })
    expect(await advanceLockRef(repo.gh.octokit, ref, LOCK, B, true)).toMatchObject({ changed: false, would_advance_to: B })
    expect(await createLockRef(repo.gh.octokit, ref, LOCK, B, true)).toMatchObject({ changed: false, current_sha: A, would_create: null })
    expect(await createCommitObject(repo.gh.octokit, ref, { tree: TREE, parent: A, message: "lock" }, true)).toMatchObject({ changed: false })
    expect(repo.gh.requests.filter((request) => !request.startsWith("GET"))).toEqual([])
    expect(repo.head()).toBe(A)
  })

  test("creates a commit object with its one parent and moves no ref", async () => {
    const repo = lockRepo(A, {})
    expect(await createCommitObject(repo.gh.octokit, ref, { tree: TREE, parent: A, message: "holder=x" }, false)).toMatchObject({
      changed: true,
      sha: C,
      tree: TREE,
      parents: [A],
    })
    expect(repo.gh.requests).toEqual(["POST /repos/o/r/git/commits"])
  })

  test("two commits from identical input send different messages, so they can never share a sha", async () => {
    const repo = lockRepo(A, {})
    const first = await createCommitObject(repo.gh.octokit, ref, { tree: TREE, parent: A, message: "holder=x" }, false)
    const second = await createCommitObject(repo.gh.octokit, ref, { tree: TREE, parent: A, message: "holder=x" }, false)
    expect(first.nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(first.nonce).not.toBe(second.nonce)
    expect(repo.messages).toEqual([`holder=x\n\nLock-Nonce: ${first.nonce}\n`, `holder=x\n\nLock-Nonce: ${second.nonce}\n`])
  })

  test.each([
    ["landed", true],
    ["did not land", false],
  ])("a 5xx after a create that %s is REF_UNCONFIRMED with changed unknown", async (_, landed) => {
    const repo = lockRepo(null, {}, { post: { status: 502, message: "Bad Gateway", landed } })
    await expect(createLockRef(repo.gh.octokit, ref, LOCK, A, false)).rejects.toMatchObject({
      code: "REF_UNCONFIRMED",
      target: { ref: LOCK, sha: A, changed: "unknown" },
    })
    expect(repo.head()).toBe(landed ? A : null)
  })

  test.each([
    ["landed", true],
    ["did not land", false],
  ])("a 5xx after an advance that %s is REF_UNCONFIRMED with changed unknown", async (_, landed) => {
    const repo = lockRepo(A, { [B]: A }, { patch: { status: 503, message: "Service Unavailable", landed } })
    await expect(advanceLockRef(repo.gh.octokit, ref, LOCK, B, false)).rejects.toMatchObject({ code: "REF_UNCONFIRMED" })
    expect(repo.head()).toBe(landed ? B : A)
  })

  test("a create retried after an unconfirmed create that landed reports the lock held, not CONFLICT", async () => {
    const repo = lockRepo(null, {}, { post: { status: 502, message: "Bad Gateway", landed: true } })
    await expect(createLockRef(repo.gh.octokit, ref, LOCK, A, false)).rejects.toMatchObject({ code: "REF_UNCONFIRMED" })
    expect(await createLockRef(repo.gh.octokit, ref, LOCK, A, false)).toMatchObject({ changed: false, holds: true, readback_sha: A })
    await expect(createLockRef(repo.gh.octokit, ref, LOCK, B, false)).rejects.toMatchObject({ code: "CONFLICT" })
  })

  test("an advance retried after an unconfirmed advance that landed reports the lock held", async () => {
    const repo = lockRepo(A, { [B]: A }, { patch: { status: 502, message: "Bad Gateway", landed: true } })
    await expect(advanceLockRef(repo.gh.octokit, ref, LOCK, B, false)).rejects.toMatchObject({ code: "REF_UNCONFIRMED" })
    expect(await advanceLockRef(repo.gh.octokit, ref, LOCK, B, false)).toMatchObject({ changed: false, holds: true })
  })

  test("a 422 Reference cannot be updated is CONFLICT, not INVALID_INPUT", async () => {
    const repo = lockRepo(A, { [B]: A }, { patch: { status: 422, message: "Reference cannot be updated", landed: false } })
    await expect(advanceLockRef(repo.gh.octokit, ref, LOCK, B, false)).rejects.toMatchObject({ code: "CONFLICT" })
    expect(repo.head()).toBe(A)
  })

  test("a readback showing a later writer reports moved_since, and a failed readback is unconfirmed", async () => {
    let reads = 0
    const moved = lockRepo(A, { [B]: A }, { read: () => (++reads === 1 ? A : C) })
    expect(await advanceLockRef(moved.gh.octokit, ref, LOCK, B, false)).toMatchObject({ changed: true, holds: false, moved_since: true, readback_sha: C })
    const gone = lockRepo(null, {}, { read: () => null })
    await expect(createLockRef(gone.gh.octokit, ref, LOCK, A, false)).rejects.toMatchObject({ code: "REF_UNCONFIRMED" })
  })

  test.each(["refs/heads/main", "refs/tags/v1", "refs/pull/1/head", "refs/HEADS/main", "heads/main", "refs/drovr", "refs/drovr/../heads/main", "refs/drovr/x.lock", "refs/drovr/.x", "refs/drovr//x", "refs/__gh__/x", `refs/drovr/${"x".repeat(250)}`])(
    "%p is refused before any request",
    async (name) => {
      const repo = lockRepo(A, { [B]: A })
      await expect(createLockRef(repo.gh.octokit, ref, name, B, false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
      await expect(advanceLockRef(repo.gh.octokit, ref, name, B, false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
      expect(repo.gh.requests).toEqual([])
    },
  )

  test.each(["main", "A".repeat(40), "a".repeat(39), ""])("%p as a sha is refused before any request", async (sha) => {
    const repo = lockRepo(A, {})
    await expect(createLockRef(repo.gh.octokit, ref, LOCK, sha, false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    await expect(createCommitObject(repo.gh.octokit, ref, { tree: sha, parent: undefined, message: "m" }, false)).rejects.toMatchObject({ code: "INVALID_INPUT" })
    expect(repo.gh.requests).toEqual([])
  })

  test("a 403 on the write is PERMISSION_DENIED", async () => {
    const gh = github({ "POST /repos/o/r/git/refs": forbidden, "GET /repos/o/r/git/ref/drovr%2Fdeploy-lock": { status: 404, body: { message: "Not Found" } } })
    await expect(createLockRef(gh.octokit, ref, LOCK, A, false)).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
  })
})
