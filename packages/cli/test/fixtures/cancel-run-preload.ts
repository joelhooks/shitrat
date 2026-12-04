// Fake HTTP only. Authentication uses the real installation client, with no network escape.
import { mock, setSystemTime } from "bun:test"
import { writeFileSync } from "node:fs"
setSystemTime(new Date("2026-12-03T16:00:00.000Z"))
const scenario = process.env.CANCEL_RUN_TEST_SCENARIO ?? "default"
const requests: string[] = []
process.on("exit", () => writeFileSync(process.env.CANCEL_RUN_TEST_AUDIT!, JSON.stringify(requests)))
const refuseSpawn = (): never => { throw new Error("Unexpected subprocess") }
Bun.spawn = refuseSpawn
Bun.spawnSync = refuseSpawn
mock.module("node:child_process", () => ({ spawn: refuseSpawn, spawnSync: refuseSpawn, exec: refuseSpawn, execSync: refuseSpawn, execFile: refuseSpawn, execFileSync: refuseSpawn, fork: refuseSpawn }))
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = ((handler: () => void, _ms?: number, ...args: unknown[]) => realSetTimeout(handler, 0, ...args)) as typeof setTimeout

const special: Record<string, string> = {
  "workflow-garbage": "jobs: [not, a, map",
  "workflow-unknown-need": "jobs:\n  a:\n    needs: ghost\n",
  "workflow-uses": "jobs:\n  queued:\n    runs-on: x\n  release:\n    needs: queued\n    uses: ./.github/workflows/release.yml\n",
  "names-duplicate": "jobs:\n  queued:\n    runs-on: x\n  deploy-staging:\n    name: Deploy\n  deploy-prod:\n    name: Deploy\n",
  "names-matrix-prefix": "jobs:\n  queued:\n    runs-on: x\n  test:\n    strategy:\n      matrix:\n        part: [a]\n  smoke:\n    name: test (smoke)\n",
  "matrix-one-leg-listed": "jobs:\n  queued:\n    runs-on: x\n  deploy:\n    needs: queued\n    strategy:\n      matrix:\n        env: [staging, prod]\n",
  "matrix-all-legs-listed": "jobs:\n  queued:\n    runs-on: x\n  deploy:\n    needs: queued\n    strategy:\n      matrix:\n        env: [staging, prod]\n",
  "matrix-uncountable": "jobs:\n  queued:\n    runs-on: x\n  deploy:\n    needs: queued\n    strategy:\n      matrix:\n        env: [staging]\n        include:\n          - env: prod\n",
}
const workflow = special[scenario] ?? `name: ship
on: push
jobs:
  switch:
    runs-on: ubuntu-latest
  dispatch:
    needs: switch
  ci:
    name: ci
  lint:
    strategy:
      matrix:
        part: [a]
  queued:
    needs: [switch, dispatch]
  deploying:
    needs: [switch, queued]
  restored:
    needs: [deploying]
  queue-alert:
    needs: [queued, deploying, restored]
`

type Job = { name: string; status: string; conclusion: string | null }
const job = (name: string, status: string, conclusion: string | null = null): Job => ({ name, status, conclusion })
const run = { id: 500, status: "in_progress", conclusion: null as string | null, event: scenario === "event-pull-request" ? "pull_request" : scenario === "event-dispatch" ? "workflow_dispatch" : "push", run_attempt: 1, path: scenario === "other-workflow" ? ".github/workflows/ci.yml" : scenario === "path-at-ref" ? ".github/workflows/ship.yml@refs/heads/other" : ".github/workflows/ship.yml", head_sha: "c".repeat(40) }
const jobs: Job[] = [
  job("switch", "completed", "success"),
  job("dispatch", "completed", "skipped"),
  job("ci", "completed", "success"),
  job("lint (a)", "completed", "success"),
  job("queued", "in_progress"),
]
const setJob = (name: string, status: string, conclusion: string | null = null) => Object.assign(jobs.find((item) => item.name === name)!, { status, conclusion })
if (scenario === "deploying-running") jobs.push(job("deploying", "in_progress"))
if (scenario === "deploying-queued") jobs.push(job("deploying", "queued"))
if (scenario === "deploying-failed") jobs.push(job("deploying", "completed", "failure"))
if (scenario === "completed") Object.assign(run, { status: "completed", conclusion: "success" })
if (scenario === "substring-name") jobs.push(job("queued-deploy", "in_progress"))
if (scenario === "duplicate-name") jobs.push(job("queued", "in_progress"))
if (scenario === "attempt-two") run.run_attempt = 2
if (scenario === "gate-done-sibling-live") { setJob("queued", "completed", "success"); setJob("ci", "in_progress") }
if (scenario === "gate-cancelled-sibling-live") { setJob("queued", "completed", "cancelled"); setJob("ci", "in_progress") }
if (scenario === "matrix-unlisted") jobs.splice(jobs.findIndex((item) => item.name === "lint (a)"), 1)
if (scenario.startsWith("matrix-") && scenario !== "matrix-unlisted") { setJob("queued", "completed", "success"); jobs.push(job("deploy (staging)", "in_progress")) }
if (scenario === "matrix-all-legs-listed") jobs.push(job("deploy (prod)", "in_progress"))
let rerunAfterCancel = false
const attemptTwoJobs: Job[] = [...jobs, job("deploying", "in_progress")]
let jobReads = 0

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  const route = `${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`
  requests.push(route)
  if (url.origin !== "https://api.github.com") throw new Error("Unexpected network origin")
  const reply = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
    Object.defineProperty(new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "x-ratelimit-remaining": "4999", ...headers } }), "url", { value: url.href })
  if (route === "POST /app/installations/123/access_tokens") return reply({ token: "FAKE-INSTALLATION-TOKEN", expires_at: "2099-01-01T00:00:00Z", permissions: { actions: scenario === "actions-read" ? "read" : "write", ...(scenario === "no-contents" ? {} : { contents: "read" }) } })
  if (!/^(token|Bearer) FAKE-INSTALLATION-TOKEN$/.test(new Headers(init?.headers).get("authorization") ?? "")) throw new Error("Wrong installation authentication")
  if (route === "GET /repos/example/project/contents/.github/workflows/ship.yml") {
    if (url.searchParams.get("ref") !== run.head_sha) throw new Error("Workflow read at the wrong ref")
    if (scenario === "workflow-404") return reply({ message: "Not Found" }, 404)
    return reply({ type: "file", encoding: "base64", content: Buffer.from(workflow).toString("base64") })
  }
  const root = "/repos/example/project/actions/runs/500"
  if (route === `GET ${root}`) {
    if (scenario === "rerun-between-reads" && jobReads > 0) return reply({ ...run, run_attempt: 2 })
    if (rerunAfterCancel) return reply({ ...run, status: "in_progress", conclusion: null, run_attempt: 2 })
    return reply(run)
  }
  if (route.startsWith(`GET ${root}/attempts/`)) {
    jobReads++
    if ((scenario === "attempt-two" || rerunAfterCancel) && route.endsWith("/attempts/2/jobs")) return reply({ total_count: attemptTwoJobs.length, jobs: attemptTwoJobs })
    if (scenario === "two-pages") {
      if (url.searchParams.get("page") === "2") return reply({ total_count: jobs.length + 1, jobs: [job("deploying", "in_progress")] })
      return reply({ total_count: jobs.length + 1, jobs }, 200, { link: `<${url.origin}${url.pathname}?per_page=100&page=2>; rel="next", <${url.origin}${url.pathname}?per_page=100&page=2>; rel="last"` })
    }
    if (scenario === "deploy-starts-between-reads" && jobReads > 1) return reply({ total_count: jobs.length + 1, jobs: [...jobs, job("deploying", "in_progress")] })
    if (scenario === "gate-succeeds-between-reads" && jobReads > 1) return reply({ total_count: jobs.length, jobs: jobs.map((item) => item.name === "queued" ? job("queued", "completed", "success") : item) })
    if (scenario === "nothing-live-before-post" && jobReads > 1) return reply({ total_count: jobs.length + 1, jobs: [...jobs.map((item) => item.name === "queued" ? job("queued", "completed", "cancelled") : item), job("deploying", "completed", "skipped"), job("restored", "completed", "skipped"), job("queue-alert", "completed", "skipped")] })
    return reply({ total_count: jobs.length, jobs })
  }
  if (route === `POST ${root}/cancel`) {
    if (scenario === "never-cancels") return reply({}, 202)
    for (const item of jobs) if (item.status !== "completed") Object.assign(item, { status: "completed", conclusion: "cancelled" })
    if (scenario === "always-jobs") jobs.push(job("deploying", "completed", "skipped"), job("restored", "completed", "skipped"), job("queue-alert", "in_progress"))
    else if (scenario === "always-deploy-after-cancel") jobs.push(job("deploying", "in_progress"))
    else if (scenario === "deploy-killed-after-cancel") jobs.push(job("deploying", "completed", "cancelled"))
    else if (scenario === "rerun-during-readback") rerunAfterCancel = true
    else Object.assign(run, { status: "completed", conclusion: "cancelled" })
    return reply({}, 202)
  }
  throw new Error(`Unexpected network request ${route}`)
}) as typeof fetch
