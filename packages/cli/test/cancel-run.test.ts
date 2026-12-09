import { describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })
const base = ["--run", "500", "--workflow", "ship.yml", "--allow-job", "switch", "--allow-job", "queued", "--allow-job", "ci", "--allow-job", "lint (a)"]
const run = async (scenario = "default", args = [...base, "--yes"]) => {
  const home = await mkdtemp(path.join(tmpdir(), "shitrat-cancel-run-test-"))
  try {
    const audit = path.join(home, "requests.json")
    const proc = Bun.spawn([process.execPath, "--preload", path.join(import.meta.dir, "fixtures/cancel-run-preload.ts"), path.join(import.meta.dir, "../src/cli.ts"), "cancel-run", ...args, "example/project"], {
      env: { PATH: process.env.PATH, HOME: home, SHITRAT_GITHUB_VIA: "direct", SHITRAT_GITHUB_APP_ID: "123", SHITRAT_GITHUB_PRIVATE_KEY: privateKey, SHITRAT_GITHUB_CLIENT_ID: "test-client", SHITRAT_GITHUB_INSTALLATIONS_JSON: '{"example":123}', CANCEL_RUN_TEST_AUDIT: audit, CANCEL_RUN_TEST_SCENARIO: scenario },
      stdout: "pipe", stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    expect(stdout + stderr).not.toContain("FAKE-INSTALLATION-TOKEN")
    const requests: string[] = JSON.parse(await readFile(audit, "utf8").catch(() => "[]"))
    const rawLog = await readFile(path.join(home, ".local/state/shitrat/run-cancels.jsonl"), "utf8").catch(() => "")
    expect(rawLog).not.toContain("FAKE-INSTALLATION-TOKEN")
    const log = rawLog.trim() ? rawLog.trim().split("\n").map((line) => JSON.parse(line)) : []
    return { envelope: JSON.parse(stdout), exitCode, posts: requests.filter((r) => r.startsWith("POST /repos/")), log }
  } finally { await rm(home, { recursive: true, force: true }) }
}
const CANCEL = "POST /repos/example/project/actions/runs/500/cancel"

describe("cancel-run CLI (fake HTTP)", () => {
  test("a run with only allowlisted jobs live cancels and reads back cancelled", async () => {
    const r = await run()
    expect(r.exitCode).toBe(0)
    expect(r.posts).toEqual([CANCEL])
    expect(r.envelope).toMatchObject({ ok: true, result: { outcome: "cancelled", github_write: true, dry_run: false, status_after: "completed/cancelled" } })
    expect(r.log).toHaveLength(1)
    expect(r.log[0]).toMatchObject({ run_id: 500, workflow: "ship.yml", outcome: "cancelled", cancel_attempted: true, status_before: "in_progress" })
  })
  for (const args of [base, [...base, "--dry-run"], [...base, "--dry-run", "--yes"]]) test(`dry run reads but never posts (${args.slice(base.length).join(" ") || "default"})`, async () => {
    const r = await run("default", args)
    expect(r.exitCode).toBe(0)
    expect(r.posts).toEqual([])
    expect(r.envelope.result).toMatchObject({ outcome: "would-cancel", dry_run: true, github_write: false })
  })
  for (const scenario of ["deploying-running", "deploying-queued", "deploying-failed"]) test(`a job outside the allowlist that is not skipped refuses (${scenario})`, async () => {
    const r = await run(scenario)
    expect(r.exitCode).not.toBe(0)
    expect(r.posts).toEqual([])
    expect(r.envelope).toMatchObject({ ok: false, error: { code: "JobsOutsideAllowlist" } })
    expect(r.envelope.error.message).toContain("deploying")
    expect(r.log[0]).toMatchObject({ outcome: "refused:JobsOutsideAllowlist", cancel_attempted: false })
  })
  test("a deploy that starts between the preview read and the pre-POST read refuses", async () => {
    const r = await run("deploy-starts-between-reads")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("JobsOutsideAllowlist")
  })
  test("a rerun between reads refuses as RunChanged", async () => {
    const r = await run("rerun-between-reads")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("RunChanged")
  })
  test("a run from another workflow refuses", async () => {
    const r = await run("other-workflow")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("WorkflowMismatch")
  })
  test("a completed run refuses", async () => {
    const r = await run("completed")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("RunCompleted")
  })
  test("allowlisted always() jobs still running after the cancel report cancel-accepted, not success", async () => {
    const r = await run("always-jobs", [...base, "--allow-job", "queue-alert", "--yes"])
    expect(r.exitCode).toBe(0)
    expect(r.posts).toEqual([CANCEL])
    expect(r.envelope.result.outcome).toBe("cancel-accepted")
  })
  test("an always() job outside the allowlist that appears after the cancel fails and is named", async () => {
    for (const scenario of ["always-jobs", "always-deploy-after-cancel", "deploy-killed-after-cancel"]) {
      const r = await run(scenario)
      expect(r.exitCode).not.toBe(0)
      expect(r.posts).toEqual([CANCEL])
      expect(r.envelope.error.code).toBe("NewJobsAfterCancel")
      expect(r.envelope.result.new_jobs_after.length).toBe(1)
    }
  })
  test("targets still live after the readback window is a mismatch", async () => {
    const r = await run("never-cancels")
    expect(r.exitCode).not.toBe(0)
    expect(r.posts).toEqual([CANCEL])
    expect(r.envelope.error.code).toBe("ReadbackMismatch")
  })
  test("an allowlisted gate job that succeeds between reads refuses, since its deploy may be unlisted", async () => {
    const r = await run("gate-succeeds-between-reads")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("UnlistedReadyJob")
    expect(r.envelope.error.message).toContain("deploying")
  })
  for (const scenario of ["gate-done-sibling-live", "gate-cancelled-sibling-live"]) test(`a gate that finished before the first read refuses while an allowlisted sibling is live (${scenario})`, async () => {
    for (const args of [base, [...base, "--yes"]]) {
      const r = await run(scenario, args)
      expect(r.exitCode).not.toBe(0)
      expect(r.posts).toEqual([])
      expect(r.envelope.error.code).toBe("UnlistedReadyJob")
      expect(r.envelope.error.message).toContain("deploying")
    }
  })
  test("a matrix job counts as listed by its expanded names, and refuses while unlisted", async () => {
    const r = await run("matrix-unlisted")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("UnlistedReadyJob")
    expect(r.envelope.error.message).toContain("lint")
  })
  test("a matrix job with a leg still unlisted refuses even when its listed leg is allowlisted", async () => {
    for (const args of [[...base, "--allow-job", "deploy (staging)"], [...base, "--allow-job", "deploy (staging)", "--yes"]]) {
      const r = await run("matrix-one-leg-listed", args)
      expect(r.exitCode).not.toBe(0)
      expect(r.posts).toEqual([])
      expect(r.envelope.error.code).toBe("UnlistedReadyJob")
      expect(r.envelope.error.message).toContain("deploy")
    }
  })
  test("a matrix job with every leg listed and allowlisted can cancel", async () => {
    const r = await run("matrix-all-legs-listed", [...base, "--allow-job", "deploy (staging)", "--allow-job", "deploy (prod)", "--yes"])
    expect(r.exitCode).toBe(0)
    expect(r.posts).toEqual([CANCEL])
    expect(r.envelope.result.outcome).toBe("cancelled")
  })
  test("an allowlisted leg of a matrix whose legs cannot be counted refuses", async () => {
    const r = await run("matrix-uncountable", [...base, "--allow-job", "deploy (staging)", "--yes"])
    expect(r.exitCode).not.toBe(0)
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("UncountableMatrix")
    expect(r.envelope.error.message).toContain("deploy (staging)")
  })
  test("a run path naming a ref refuses as out of scope", async () => {
    for (const args of [base, [...base, "--yes"]]) {
      const r = await run("path-at-ref", args)
      expect(r.posts).toEqual([])
      expect(r.envelope.error.code).toBe("UnsupportedWorkflow")
      expect(r.envelope.error.message).toContain("@refs/heads/other")
    }
  })
  test("readback stays on the cancelled attempt when a rerun starts a new one", async () => {
    const r = await run("rerun-during-readback")
    expect(r.exitCode).toBe(0)
    expect(r.posts).toEqual([CANCEL])
    expect(r.envelope.result.outcome).toBe("cancel-accepted")
    expect(r.envelope.result.jobs_after.map((job: { name: string }) => job.name)).not.toContain("deploying")
    expect(r.envelope.result.jobs_after.find((job: { name: string }) => job.name === "queued")).toMatchObject({ status: "completed", conclusion: "cancelled" })
  })
  for (const scenario of ["workflow-404", "workflow-garbage", "workflow-unknown-need"]) test(`an unreadable workflow refuses, never counts as safe (${scenario})`, async () => {
    const r = await run(scenario)
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("WorkflowUnreadable")
  })
  for (const [scenario, code] of [["workflow-uses", "UnsupportedWorkflow"], ["event-pull-request", "UnsupportedEvent"], ["names-duplicate", "AmbiguousJobNames"], ["names-matrix-prefix", "AmbiguousJobNames"]] as const) test(`out-of-scope runs refuse (${scenario})`, async () => {
    for (const args of [base, [...base, "--yes"]]) {
      const r = await run(scenario, args)
      expect(r.exitCode).not.toBe(0)
      expect(r.posts).toEqual([])
      expect(r.envelope.error.code).toBe(code)
      expect(r.log[0].outcome).toBe(`refused:${code}`)
    }
  })
  test("a workflow_dispatch run is in scope", async () => {
    const r = await run("event-dispatch")
    expect(r.exitCode).toBe(0)
    expect(r.envelope.result.outcome).toBe("cancelled")
  })
  test("a token without contents: read refuses before reading", async () => {
    const r = await run("no-contents")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("PermissionDenied")
    expect(r.envelope.error.message).toContain("contents: read")
  })
  test("a blocking job on the second page of jobs refuses", async () => {
    const r = await run("two-pages")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("JobsOutsideAllowlist")
    expect(r.envelope.error.message).toContain("deploying")
  })
  test("a new job that reads cancelled after the POST fails and is named", async () => {
    const r = await run("deploy-killed-after-cancel")
    expect(r.exitCode).not.toBe(0)
    expect(r.posts).toEqual([CANCEL])
    expect(r.envelope.error.code).toBe("NewJobsAfterCancel")
    expect(r.envelope.result.new_jobs_after).toEqual(["deploying (completed/cancelled)"])
  })
  test("no live job at the pre-POST read refuses", async () => {
    const r = await run("nothing-live-before-post")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("NothingLive")
  })
  test("allowlist names match exactly, not as substrings", async () => {
    const r = await run("substring-name")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.message).toContain("queued-deploy")
  })
  test("jobs come from the run's current attempt", async () => {
    const r = await run("attempt-two")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.message).toContain("deploying")
  })
  test("an allowlisted name shared by two jobs refuses", async () => {
    const r = await run("duplicate-name")
    expect(r.posts).toEqual([])
    expect(r.envelope.error.code).toBe("DuplicateJobName")
  })
  test("actions: read previews but cannot cancel", async () => {
    const preview = await run("actions-read", base)
    expect(preview.envelope.result.outcome).toBe("would-cancel")
    const write = await run("actions-read")
    expect(write.posts).toEqual([])
    expect(write.envelope.error.code).toBe("PermissionDenied")
  })
  test("inputs refuse before authentication", async () => {
    for (const [args, code] of [
      [["--workflow", "ship.yml", "--allow-job", "queued"], "InvalidRun"],
      [["--run", "500", "--allow-job", "queued"], "InvalidWorkflow"],
      [["--run", "500", "--workflow", "ship.yml"], "InvalidAllowlist"],
    ] as const) {
      const r = await run("default", [...args, "--yes"])
      expect(r.posts).toEqual([])
      expect(r.envelope.error.code).toBe(code)
    }
  })
})
