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

type Job = { name: string; status: string; conclusion: string | null }
const job = (name: string, status: string, conclusion: string | null = null): Job => ({ name, status, conclusion })
const run = { id: 500, status: "in_progress", conclusion: null as string | null, run_attempt: 1, path: scenario === "other-workflow" ? ".github/workflows/ci.yml" : ".github/workflows/ship.yml", head_sha: "c".repeat(40) }
const jobs: Job[] = [
  job("switch", "completed", "success"),
  job("dispatch", "completed", "skipped"),
  job("queued", "in_progress"),
]
if (scenario === "deploying-running") jobs.push(job("deploying", "in_progress"))
if (scenario === "deploying-queued") jobs.push(job("deploying", "queued"))
if (scenario === "deploying-failed") jobs.push(job("deploying", "completed", "failure"))
if (scenario === "completed") Object.assign(run, { status: "completed", conclusion: "success" })
if (scenario === "substring-name") jobs.push(job("queued-deploy", "in_progress"))
if (scenario === "duplicate-name") jobs.push(job("queued", "in_progress"))
if (scenario === "attempt-two") run.run_attempt = 2
const attemptTwoJobs: Job[] = [...jobs, job("deploying", "in_progress")]
let jobReads = 0
let runReads = 0

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  const route = `${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`
  requests.push(route)
  if (url.origin !== "https://api.github.com") throw new Error("Unexpected network origin")
  const reply = (data: unknown, status = 200) =>
    Object.defineProperty(new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "x-ratelimit-remaining": "4999" } }), "url", { value: url.href })
  if (route === "POST /app/installations/123/access_tokens") return reply({ token: "FAKE-INSTALLATION-TOKEN", expires_at: "2099-01-01T00:00:00Z", permissions: { actions: scenario === "actions-read" ? "read" : "write" } })
  if (!/^(token|Bearer) FAKE-INSTALLATION-TOKEN$/.test(new Headers(init?.headers).get("authorization") ?? "")) throw new Error("Wrong installation authentication")
  const root = "/repos/example/project/actions/runs/500"
  if (route === `GET ${root}`) {
    runReads++
    if (scenario === "rerun-between-reads" && runReads > 1) return reply({ ...run, run_attempt: 2 })
    return reply(run)
  }
  if (route.startsWith(`GET ${root}/attempts/`)) {
    jobReads++
    if (scenario === "attempt-two" && route.endsWith("/attempts/2/jobs")) return reply({ total_count: attemptTwoJobs.length, jobs: attemptTwoJobs })
    if (scenario === "deploy-starts-between-reads" && jobReads > 1) return reply({ total_count: jobs.length + 1, jobs: [...jobs, job("deploying", "in_progress")] })
    if (scenario === "gate-succeeds-between-reads" && jobReads > 1) return reply({ total_count: jobs.length, jobs: jobs.map((item) => item.name === "queued" ? job("queued", "completed", "success") : item) })
    if (scenario === "nothing-live-before-post" && jobReads > 1) return reply({ total_count: jobs.length, jobs: jobs.map((item) => item.name === "queued" ? job("queued", "completed", "cancelled") : item) })
    return reply({ total_count: jobs.length, jobs })
  }
  if (route === `POST ${root}/cancel`) {
    if (scenario === "never-cancels") return reply({}, 202)
    for (const item of jobs) if (item.status !== "completed") Object.assign(item, { status: "completed", conclusion: "cancelled" })
    if (scenario === "always-jobs") jobs.push(job("queue-alert", "in_progress"))
    else if (scenario === "always-deploy-after-cancel") jobs.push(job("deploying", "in_progress"))
    else Object.assign(run, { status: "completed", conclusion: "cancelled" })
    return reply({}, 202)
  }
  throw new Error(`Unexpected network request ${route}`)
}) as typeof fetch
