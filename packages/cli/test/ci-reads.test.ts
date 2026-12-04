import { Octokit } from "@octokit/rest"
import { describe, expect, test } from "bun:test"
import {
  ACTIONS_READ_MISSING,
  CiReadError,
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

const suiteRun = (suite: number, id: number, name: string, status: string, conclusion: string | null) => ({
  ...checkRun(id, name, status, conclusion),
  check_suite: { id: suite },
})

const headRun = (id: number, workflow: number, suite: number, status: string, createdAt: string, event = "pull_request") => ({
  id,
  workflow_id: workflow,
  event,
  check_suite_id: suite,
  status,
  created_at: createdAt,
})

const workflowRunsRoute = (runs: ReturnType<typeof headRun>[] | Reply): Record<string, Reply> => ({
  [`GET /repos/o/r/actions/runs?head_sha=${SHA}&per_page=100`]: Array.isArray(runs) ? { body: { total_count: runs.length, workflow_runs: runs } } : runs,
})

// A label that switches CI to its full suite starts a second run of the same workflow on the same head,
// and concurrency cancels the first. The cancelled run's rows stay on the commit beside the green ones.
const cancelledLight = [
  suiteRun(1, 1, "lint", "completed", "cancelled"),
  suiteRun(1, 2, "unit", "completed", "cancelled"),
  suiteRun(1, 3, "checks", "completed", "failure"),
]
const greenFull = [
  suiteRun(2, 4, "lint", "completed", "success"),
  suiteRun(2, 5, "unit", "completed", "success"),
  suiteRun(2, 6, "integration", "completed", "success"),
  suiteRun(2, 7, "checks", "completed", "success"),
]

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

  test("a cancelled run that a newer completed run of the same workflow replaced does not count", async () => {
    const gh = github({
      ...checksRoutes([...cancelledLight, ...greenFull, suiteRun(3, 8, "review", "completed", "failure")]),
      ...workflowRunsRoute([
        headRun(100, 10, 1, "completed", "2026-01-01T10:00:00Z"),
        headRun(101, 10, 2, "completed", "2026-01-01T10:01:00Z"),
        headRun(102, 20, 3, "completed", "2026-01-01T10:00:00Z"),
      ]),
    })
    const result = await readChecks(gh.octokit, ref, SHA)
    expect(result.check_runs.map((run) => run.id)).toEqual([4, 5, 6, 7, 8])
    expect(result.superseded).toEqual({
      read: true,
      check_runs: [
        { id: 1, name: "lint", conclusion: "cancelled", workflow_run_id: 100, superseded_by: 101 },
        { id: 2, name: "unit", conclusion: "cancelled", workflow_run_id: 100, superseded_by: 101 },
        { id: 3, name: "checks", conclusion: "failure", workflow_run_id: 100, superseded_by: 101 },
      ],
    })
    expect(result.summary).toMatchObject({ verdict: "failure", failing: ["review"] })
  })

  test("with the cancelled run replaced and nothing else failing, the head is green", async () => {
    const gh = github({
      ...checksRoutes([...cancelledLight, ...greenFull]),
      ...workflowRunsRoute([headRun(100, 10, 1, "completed", "2026-01-01T10:00:00Z"), headRun(101, 10, 2, "completed", "2026-01-01T10:01:00Z")]),
    })
    expect((await readChecks(gh.octokit, ref, SHA)).summary).toMatchObject({ verdict: "success", failing: [], pending: [] })
  })

  test("a cancelled run with no newer completed run still fails the head", async () => {
    const gh = github({
      ...checksRoutes(cancelledLight),
      ...workflowRunsRoute([headRun(100, 10, 1, "completed", "2026-01-01T10:00:00Z")]),
    })
    const result = await readChecks(gh.octokit, ref, SHA)
    expect(result.superseded).toEqual({ read: true, check_runs: [] })
    expect(result.summary).toMatchObject({ verdict: "failure", failing: ["lint", "unit", "checks"] })
  })

  test("a newer run still going replaces nothing: the older result stays and its jobs read pending", async () => {
    const gh = github({
      ...checksRoutes([...cancelledLight, suiteRun(2, 4, "lint", "in_progress", null)]),
      ...workflowRunsRoute([headRun(100, 10, 1, "completed", "2026-01-01T10:00:00Z"), headRun(101, 10, 2, "in_progress", "2026-01-01T10:01:00Z")]),
    })
    const result = await readChecks(gh.octokit, ref, SHA)
    expect(result.superseded).toEqual({ read: true, check_runs: [] })
    expect(result.summary).toMatchObject({ failing: ["lint", "unit", "checks"], pending: ["lint"] })
  })

  test("an older completed run of a different workflow is not replaced", async () => {
    const gh = github({
      ...checksRoutes([...cancelledLight, ...greenFull]),
      ...workflowRunsRoute([headRun(100, 10, 1, "completed", "2026-01-01T10:00:00Z"), headRun(101, 11, 2, "completed", "2026-01-01T10:01:00Z")]),
    })
    const result = await readChecks(gh.octokit, ref, SHA)
    expect(result.summary.verdict).toBe("failure")
    expect(result.superseded).toEqual({ read: true, check_runs: [] })
  })

  test("a newer run of the same workflow for another event is not a replacement", async () => {
    const gh = github({
      ...checksRoutes([...cancelledLight, ...greenFull]),
      ...workflowRunsRoute([
        headRun(100, 10, 1, "completed", "2026-01-01T10:00:00Z", "merge_group"),
        headRun(101, 10, 2, "completed", "2026-01-01T10:01:00Z", "pull_request"),
      ]),
    })
    const result = await readChecks(gh.octokit, ref, SHA)
    expect(result.superseded).toEqual({ read: true, check_runs: [] })
    expect(result.summary.verdict).toBe("failure")
  })

  test("without Actions: read every run counts, and the reply says the replaced runs could not be read", async () => {
    const gh = github({ ...checksRoutes([...cancelledLight, ...greenFull]), ...workflowRunsRoute(forbidden) })
    const result = await readChecks(gh.octokit, ref, SHA)
    expect(result.check_runs).toHaveLength(7)
    expect(result.summary.verdict).toBe("failure")
    expect(result.superseded).toMatchObject({ read: false, reason: expect.stringContaining("Actions: read") })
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

  test("a head whose cancelled run was replaced by a green one reads success, with the replaced rows counted", async () => {
    const gh = github({
      "GET /repos/o/r/pulls/7": { body: pull },
      ...checksRoutes([...cancelledLight, ...greenFull]),
      ...workflowRunsRoute([headRun(100, 10, 1, "completed", "2026-01-01T10:00:00Z"), headRun(101, 10, 2, "completed", "2026-01-01T10:01:00Z")]),
    })
    expect(await readPullRequestStatus(gh.octokit, ref, 7)).toMatchObject({
      checks: { verdict: "success", failing: [], failing_runs: [], superseded_check_runs: 3 },
    })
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
