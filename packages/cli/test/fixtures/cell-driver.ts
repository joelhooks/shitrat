import { AsyncLocalStorage } from "node:async_hooks"
import { Effect } from "effect"
import { createRepoOctokit, listInstallations } from "../../src/github-app.js"
import { createOrgOctokit } from "../../src/org-runners.js"
import { runCellGit } from "../../src/git-push.js"
import { cellFetch, GitHubCellError, requireDirectGitHub, selectGitHubPath, withCellCommand } from "../../src/github-cell.js"

try {
  await withCellCommand(async () => {
    if (process.argv[2]?.startsWith("fallback-")) {
      const mode = process.argv[2]
      const originalFetch = globalThis.fetch
      const originalGetStore = AsyncLocalStorage.prototype.getStore
      let directCalls = 0
      const untypedFailure = new Error("fixture unknown failure")
      const missingStoreFailure = new GitHubCellError("configuration", "fixture missing command state")
      const request = () => cellFetch("https://api.github.com/repos/example/project/issues", {
        method: "POST", headers: { authorization: "Bearer {{secret:shitrat-github/example}}" }, body: JSON.stringify({ title: "fixture write" }),
      })
      if (mode === "fallback-write-timeout" || mode === "fallback-write-abort") {
        globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
          const response = await originalFetch(input, init)
          // The fake cell has already accepted the write. Losing its reply must
          // never authorize a second attempt through direct authentication.
          await response.arrayBuffer()
          throw new DOMException("fixture transport diagnostic", mode === "fallback-write-timeout" ? "TimeoutError" : "AbortError")
        }, { preconnect: originalFetch.preconnect })
      }
      try {
        if (mode === "fallback-app-after-direct-selection") requireDirectGitHub()
        if (mode === "fallback-after-request" || mode === "fallback-app-after-request" || mode === "fallback-app-after-direct-selection") await request()
        if (mode === "fallback-app-after-request" || mode === "fallback-app-after-direct-selection") {
          requireDirectGitHub()
          directCalls++
        } else {
          await selectGitHubPath({
            cell: async () => {
              if (mode === "fallback-missing-store") {
                AsyncLocalStorage.prototype.getStore = () => undefined
                throw missingStoreFailure
              }
              if (mode === "fallback-untyped") throw untypedFailure
              if (mode === "fallback-unlisted-reason") throw Object.assign(new GitHubCellError("client"), { reason: "future-setup-reason" })
              if (mode === "fallback-unsupported") throw new GitHubCellError("unsupported")
              if (mode === "fallback-git-push") {
                const result = await runCellGit({ args: JSON.parse(process.env.CELL_TEST_GIT_ARGS!), cwd: process.env.CELL_TEST_GIT_CWD!, placeholder: "{{secret:shitrat-github/example}}" })
                return new Response(result.stdout)
              }
              if (mode === "fallback-damaged") return await cellFetch("https://api.github.com/repos/example/project/contents/notes.svx", { headers: { authorization: "Bearer {{secret:shitrat-github/example}}" } })
              if (mode === "fallback-configuration" || mode === "fallback-after-request") throw new GitHubCellError("configuration")
              const response = await request()
              if (mode === "fallback-client-after-request") throw new GitHubCellError("client")
              if (!response.ok) throw new Error("fixture upstream failure")
              return response
            },
            direct: async () => { directCalls++; return new Response("direct fixture") },
          })
        }
        process.stdout.write(JSON.stringify({ directCalls }))
      } catch (error) {
        if (!(error instanceof Error)) throw error
        process.stdout.write(JSON.stringify({ directCalls, ...(mode === "fallback-untyped" || mode === "fallback-missing-store" ? { originalPreserved: error === (mode === "fallback-missing-store" ? missingStoreFailure : untypedFailure) } : {}), error: { name: error.name, message: error.message, ...(error instanceof GitHubCellError ? { reason: error.reason } : {}) } }))
      } finally {
        globalThis.fetch = originalFetch
        AsyncLocalStorage.prototype.getStore = originalGetStore
      }
    } else if (process.argv[2] === "transport-errors") {
      const errors = []
      for (const kind of ["AbortError", "TimeoutError"]) {
        try {
          await cellFetch("https://api.github.com/repos/example/project", {
            headers: { authorization: "Bearer {{secret:shitrat-github/example}}" },
            signal: AbortSignal.abort(new DOMException("fixture transport details must not escape", kind)),
          })
        } catch (error) {
          if (!(error instanceof Error)) throw error
          errors.push({ name: error.name, message: error.message })
        }
      }
      process.stdout.write(JSON.stringify({ errors }))
    } else if (process.argv[2]?.startsWith("nul-body-")) {
      try {
        const response = await cellFetch("https://api.github.com/repos/example/project/contents/notes.svx", {
          headers: { authorization: "Bearer {{secret:shitrat-github/example}}" },
        })
        const bytes = Buffer.from(await response.arrayBuffer())
        process.stdout.write(JSON.stringify({ status: response.status, nuls: bytes.filter((byte) => byte === 0).length }))
      } catch (error) {
        if (!(error instanceof GitHubCellError)) throw error
        process.stdout.write(JSON.stringify({ error: { reason: error.reason, message: error.message } }))
      }
    } else if (process.argv[2] === "nonce-refusal" || process.argv[2] === "nonce-echo") {
      const request = () => cellFetch("https://api.github.com/repos/example/project", {
        headers: { authorization: "Bearer {{secret:shitrat-github/example}}", "x-sc-forward-token": "caller-must-not-control-the-nonce" },
      })
      if (process.argv[2] === "nonce-echo") {
        const response = await request()
        process.stdout.write(JSON.stringify({ headers: Object.fromEntries(response.headers), body: await response.text() }))
      } else {
        const errors = []
        for (let attempt = 0; attempt < 2; attempt++) {
          try { await request() } catch (error) {
            if (!(error instanceof GitHubCellError)) throw error
            errors.push({ reason: error.reason, message: error.message })
          }
        }
        process.stdout.write(JSON.stringify({ errors }))
      }
    } else if (process.argv[2] === "invalid-urls") {
      const errors = []
      for (const input of ["", "/relative", "https://unapproved.example.invalid/", "http://api.github.com/repos/example/project"]) {
        try { await cellFetch(input) } catch (error) {
          if (!(error instanceof GitHubCellError)) throw error
          errors.push({ reason: error.reason, message: error.message })
        }
      }
      process.stdout.write(JSON.stringify({ errors }))
    } else if (process.argv[2] === "auto-push") {
      // Same route selection and authenticated transport used by pushCmd.
      const { token } = await Effect.runPromise(createRepoOctokit({ owner: "example", repo: "project", fullName: "example/project" }))
      const result = await runCellGit({ args: JSON.parse(process.env.CELL_TEST_GIT_ARGS!), cwd: process.env.CELL_TEST_GIT_CWD!, placeholder: token.token })
      process.stdout.write(JSON.stringify(result))
    } else if (process.argv[2] === "git") {
      await cellFetch("https://api.github.com/repos/example/project", {
        headers: { authorization: "Bearer {{secret:shitrat-github/example}}" },
      })
      const result = await runCellGit({
        args: JSON.parse(process.env.CELL_TEST_GIT_ARGS!),
        cwd: process.env.CELL_TEST_GIT_CWD!,
        placeholder: "{{secret:shitrat-github/example}}",
      })
      process.stdout.write(JSON.stringify(result))
    } else if (process.argv[2] === "installations") {
      await Effect.runPromise(listInstallations)
    } else {
      const octokit = process.argv[2] === "org"
        ? await Effect.runPromise(createOrgOctokit("example"))
        : (await Effect.runPromise(createRepoOctokit({ owner: "example", repo: "project", fullName: "example/project" }))).octokit
      const request = () => octokit.request(process.argv[2] === "response-url" ? "GET /repos/example/project?per_page=2&page=3" : "GET /repos/example/project")
      const result = process.argv[2] === "parallel" ? (await Promise.all([request(), request()]))[0]! : await request()
      if (process.argv[2] === "twice" || process.argv[2] === "throw-after-request") await request()
      if (process.argv[2] === "throw-after-request") throw new Error("fixture failure after requests")
      process.stdout.write(JSON.stringify({ data: result.data, ...(process.argv[2] === "response-url" ? { url: result.url } : {}) }))
    }
  })
} catch {
  process.stdout.write(JSON.stringify({ failed: true }))
  process.exitCode = 1
}
