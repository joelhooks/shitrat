import { Args, Command, Options } from "@effect/cli"
import { Console, Effect, Option } from "effect"
import { createHash } from "node:crypto"
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  createRepoOctokit,
  listInstallations,
  parseRepo,
  type GitHubOctokit,
} from "../github-app.js"
import {
  fetchPushRefs,
  inspectPushRepository,
  pushWithGit,
  readOutgoingPatches,
  resolvePushPlan,
  runCellGit,
  ShitRatPushError,
} from "../git-push.js"
import {
  describeFinding,
  judge,
  loadGuardConfig,
  readRepoAllow,
  logWaivers,
  refusalFix,
  rulesFor,
  scanMessage,
  scanPatch,
} from "../public-push-guard.js"
import { attestPushedSha, withAttest } from "../attest.js"
import { GitHubCellError, isCellPlaceholder } from "../github-cell.js"
import { gitEnvironment } from "../child-environment.js"
import { UntrustedSecretsExecutableError } from "../executable-trust.js"
import {
  advanceLockRef,
  CiReadError,
  createCommitObject,
  createLockRef,
  dispatchWorkflow,
  DispatchUnconfirmedError,
  readRepoPath,
  setWorkflowState,
  isFailingRun,
  parseDispatchInputs,
  readChecks,
  readJobLog,
  readPullRequestStatus,
  rerunWorkflowRun,
} from "../ci-reads.js"
import { labelIssue, setCommitStatus } from "../labels-statuses.js"
import { createIssue, editIssue, issuePinRequest, setIssuePinned } from "../github-issues.js"
import { createAnnotatedTag, createGitHubRelease, GitHubReleaseError } from "../github-releases.js"
import { convertPullRequestToDraft, enqueuePullRequest, isMergeQueueRequired, readyPullRequest } from "../merge-queue.js"
import { errorMessage, failure, json, success, type NextAction } from "../response.js"

const repoArg = Args.text({ name: "repo" }).pipe(
  Args.withDescription("Repository in owner/repo form"),
)

const issueNumberArg = Args.integer({ name: "number" }).pipe(
  Args.withDescription("Issue or pull request number"),
)

const commentIdArg = Args.integer({ name: "comment-id" }).pipe(
  Args.withDescription("Review comment id to reply to"),
)

const bodyOption = Options.text("body").pipe(
  Options.withDescription("Markdown body text"),
  Options.optional,
)

const bodyFileOption = Options.text("body-file").pipe(
  Options.withDescription("Path to markdown body file"),
  Options.optional,
)

const eventOption = Options.choice("event", ["APPROVE", "REQUEST_CHANGES", "COMMENT"] as const).pipe(
  Options.withDescription("Pull request review event"),
  Options.withDefault("COMMENT" as const),
)

const branchOption = Options.text("branch").pipe(
  Options.withDescription("Target branch"),
  Options.withDefault("main"),
)

const pushBranchOption = Options.text("branch").pipe(
  Options.withDescription("Local branch to push; defaults to the checked-out branch"),
  Options.optional,
)

const repoDirOption = Options.text("repo-dir").pipe(
  Options.withDescription("Local git worktree to push from; defaults to cwd"),
  Options.withDefault(process.cwd()),
)

const allowAnyAuthorOption = Options.boolean("allow-any-author").pipe(
  Options.withDescription("Allow outgoing commits not authored by shitratgit[bot]"),
)

const allowPublicPathOption = Options.text("allow-public-path").pipe(
  Options.repeated,
  Options.withDescription(
    "Public repos only: waive a known-safe path, home-path or hostname finding in files matching this glob (logged). Secrets are never waived.",
  ),
)

const messageOption = Options.text("message").pipe(
  Options.withDescription("Git commit message"),
)

const titleOption = Options.text("title").pipe(
  Options.withDescription("Pull request title"),
)

const optionalTitleOption = Options.text("title").pipe(
  Options.withDescription("Updated pull request title"),
  Options.optional,
)

const optionalBaseOption = Options.text("base").pipe(
  Options.withDescription("Updated base branch"),
  Options.optional,
)

const pullStateOption = Options.choice("state", ["open", "closed"] as const).pipe(
  Options.withDescription("Updated pull request state"),
  Options.optional,
)

const draftOption = Options.boolean("draft").pipe(
  Options.withDescription("Open the pull request as a draft"),
)

const mergeMethodOption = Options.choice("method", ["merge", "squash", "rebase"] as const).pipe(
  Options.withDescription("Pull request merge method"),
  Options.withDefault("squash" as const),
)

const queueMethodOption = Options.choice("method", ["merge", "squash", "rebase"] as const).pipe(
  Options.withDescription("Expected merge queue method; refuses when the queue is configured differently"),
  Options.optional,
)

const readDryRunOption = Options.boolean("dry-run").pipe(
  Options.withDescription("Read the pull request from GitHub and report what would change, without writing"),
)

const addLabelOption = Options.text("add").pipe(
  Options.withDescription("Label to add; repeat for each label. The label must already exist in the repository"),
  Options.repeated,
)

const removeLabelOption = Options.text("remove").pipe(
  Options.withDescription("Label to remove; repeat for each label. Removing a label that is not there is a no-op"),
  Options.repeated,
)

const labelDryRunOption = Options.boolean("dry-run").pipe(
  Options.withDescription("Read the issue or pull request and its labels and report what would change, without writing"),
)

const shaArg = Args.text({ name: "sha" }).pipe(
  Args.withDescription("Commit sha; a short sha is resolved to the full sha, and refused when GitHub cannot resolve it to one commit"),
)

const commitStateOption = Options.choice("state", ["pending", "success", "failure", "error"] as const).pipe(
  Options.withDescription("Commit status state"),
)

const statusContextOption = Options.text("context").pipe(
  Options.withDescription("Status context name, e.g. gavel/hold"),
)

const statusDescriptionOption = Options.text("description").pipe(
  Options.withDescription("Short status description, at most 140 characters"),
)

const targetUrlOption = Options.text("target-url").pipe(
  Options.withDescription("Optional http(s) URL the status links to"),
  Options.optional,
)

const statusDryRunOption = Options.boolean("dry-run").pipe(
  Options.withDescription("Resolve the sha and read the current status for this context, without writing"),
)

const checksShaArg = Args.text({ name: "sha" }).pipe(
  Args.withDescription("Commit sha, or a branch or tag to read its head commit"),
)

const jobIdArg = Args.integer({ name: "job-id" }).pipe(
  Args.withDescription("GitHub Actions job id; for Actions checks this is the check run id"),
)

const tailOption = Options.integer("tail").pipe(
  Options.withDescription("Return the last N log lines; 0 returns the whole log"),
  Options.withDefault(300),
)

const runIdArg = Args.integer({ name: "run-id" }).pipe(
  Args.withDescription("GitHub Actions workflow run id"),
)

const failedJobsOption = Options.boolean("failed").pipe(
  Options.withDescription("Rerun only the failed jobs (and their dependents) instead of the whole run"),
)

const rerunDryRunOption = Options.boolean("dry-run").pipe(
  Options.withDescription("Read the run and report what would be rerun, without writing"),
)

const commitTitleOption = Options.text("commit-title").pipe(
  Options.withDescription("Optional merge commit title"),
  Options.optional,
)

const commitMessageOption = Options.text("commit-message").pipe(
  Options.withDescription("Optional merge commit message"),
  Options.optional,
)

const fileOption = Options.text("file").pipe(
  Options.withDescription("Local file to commit"),
)

const repoPathOption = Options.text("path").pipe(
  Options.withDescription("Target file path in the GitHub repository; defaults to --file relative to cwd"),
  Options.optional,
)

const filesOption = Options.text("file").pipe(
  Options.withDescription("Local file to include in an atomic multi-file commit; repeat for each file"),
  Options.repeated,
)

const createBranchFromOption = Options.text("create-branch-from").pipe(
  Options.withDescription("Create --branch from this existing branch/ref if it does not exist"),
  Options.optional,
)

const baseOption = Options.text("base").pipe(
  Options.withDescription("Base branch to merge into"),
  Options.withDefault("main"),
)

const headOption = Options.text("head").pipe(
  Options.withDescription("Head branch or ref to merge from"),
)

const dryRunOption = Options.boolean("dry-run").pipe(
  Options.withDescription("Preview the commit payload without contacting GitHub or writing anything"),
)

const shitRatCommitIdentity = () => ({
  name: "shitratgit[bot]",
  email: "286405550+shitratgit[bot]@users.noreply.github.com",
  date: new Date().toISOString(),
})

const printSuccess = (command: string, result: unknown, nextActions: readonly NextAction[] = []) =>
  Console.log(json(success(command, result, nextActions)))

const printFailure = (
  command: string,
  error: unknown,
  code: string,
  fix: string,
  nextActions: readonly NextAction[] = [],
) => Effect.gen(function* () {
  // All commands sharing this wrapper must fail closed for shell callers.
  process.exitCode = 1
  // Effect's default tryPromise and Octokit both wrap causes. Preserve a typed
  // cell refusal without reflecting arbitrary nested transport diagnostics.
  const seen = new Set<unknown>()
  let cause = error
  while (typeof cause === "object" && cause !== null && !seen.has(cause)) {
    if (cause instanceof GitHubCellError) {
      const envelope = failure(command, cause.message, cause.code, fix, nextActions)
      yield* Console.log(json({ ...envelope, error: { ...envelope.error, reason: cause.reason } }))
      return
    }
    if (cause instanceof UntrustedSecretsExecutableError) {
      yield* Console.log(json(failure(command, cause.message, cause.code, "Install secrets in an absolute PATH directory; fix executable and ancestor ownership and permissions.", nextActions)))
      return
    }
    seen.add(cause)
    cause = "cause" in cause ? cause.cause : undefined
  }
  yield* Console.log(json(failure(command, errorMessage(error), code, fix, nextActions)))
})

// CI commands exit non-zero on failure so shell watches fail closed; the envelope carries the typed code.
const printCiFailure = (command: string, error: unknown, code: string, fix: string) =>
  Effect.gen(function* () {
    process.exitCode = 1
    yield* printFailure(command, error, error instanceof CiReadError ? error.code : code, fix)
  })

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))

const optionToUndefined = <A>(option: Option.Option<A>): A | undefined =>
  Option.isSome(option) ? option.value : undefined

const readBody = (
  command: string,
  body: Option.Option<string>,
  bodyFile: Option.Option<string>,
): Effect.Effect<string, Error> =>
  Effect.tryPromise({
    try: async () => {
      const inline = optionToUndefined(body)
      const file = optionToUndefined(bodyFile)
      if (inline && file) throw new Error("Use either --body or --body-file, not both.")
      if (inline) return inline
      if (file) return await Bun.file(file).text()
      throw new Error(`Missing body. Use ${command} --body '<markdown>' or --body-file review.md`)
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

const readOptionalBody = (
  body: Option.Option<string>,
  bodyFile: Option.Option<string>,
): Effect.Effect<string | undefined, Error> =>
  Effect.tryPromise({
    try: async () => {
      const inline = optionToUndefined(body)
      const file = optionToUndefined(bodyFile)
      if (inline && file) throw new Error("Use either --body or --body-file, not both.")
      if (inline) return inline
      if (file) return await Bun.file(file).text()
      return undefined
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

const normalizeRepoPath = (value: string): string => {
  const raw = value.trim()
  if (raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new Error(`Invalid repository path '${value}'. Use a relative path, not an absolute path.`)
  }

  const normalized = raw.replaceAll("\\", "/").replace(/^\.\//, "")
  const parts = normalized.split("/").filter((part) => part.length > 0 && part !== ".")
  if (parts.length === 0 || parts.some((part) => part === "..")) {
    throw new Error(`Invalid repository path '${value}'. Use a relative path without '..'.`)
  }
  if (parts.some((part) => part === ".git")) {
    throw new Error("Refusing to commit files under .git/.")
  }
  return parts.join("/")
}

const deriveRepoPath = (file: string, explicitPath: Option.Option<string>): string => {
  const provided = optionToUndefined(explicitPath)
  if (provided) return normalizeRepoPath(provided)

  const resolved = path.resolve(file)
  const relative = path.relative(process.cwd(), resolved)
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Absolute/outside-cwd --file requires an explicit --path <repo-path>.")
  }

  return normalizeRepoPath(relative)
}

const MAX_COMMIT_FILE_BYTES = 5 * 1024 * 1024
const MAX_COMMIT_BATCH_BYTES = 10 * 1024 * 1024

interface PreparedCommitFile {
  readonly localPath: string
  readonly repoPath: string
  readonly size: number
  readonly sha256: string
  readonly base64: string
  readonly gitMode: "100644" | "100755"
}

export const gitModeFromFileMode = (mode: number): "100644" | "100755" =>
  mode & 0o111 ? "100755" : "100644"

const prepareCommitFile = (
  file: string,
  explicitPath: Option.Option<string>,
): Effect.Effect<PreparedCommitFile, Error> =>
  Effect.tryPromise({
    try: async () => {
      const localPath = path.resolve(file)
      const repoPath = deriveRepoPath(file, explicitPath)
      const info = await lstat(localPath).catch(() => undefined)
      if (!info) throw new Error(`Local file not found: ${file}`)
      if (info.isSymbolicLink()) throw new Error(`Refusing to commit symlink: ${file}`)
      if (!info.isFile()) throw new Error(`Refusing to commit non-file path: ${file}`)
      if (info.size > MAX_COMMIT_FILE_BYTES) {
        throw new Error(
          `File '${file}' is ${info.size} bytes; commit-file is capped at ${MAX_COMMIT_FILE_BYTES} bytes. Use normal git for large artifacts.`,
        )
      }
      const source = Bun.file(localPath)
      const bytes = Buffer.from(await source.arrayBuffer())
      return {
        localPath,
        repoPath,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        base64: bytes.toString("base64"),
        gitMode: gitModeFromFileMode(info.mode),
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

const isNotFoundError = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "status" in error && error.status === 404

const isEmptyRepositoryError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("status" in error)) return false
  const message = "message" in error ? String(error.message) : ""
  return error.status === 409 && /Git Repository is empty/i.test(message)
}

const isAlreadyExistsError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null || !("status" in error)) return false
  const message = "message" in error ? String(error.message) : ""
  return error.status === 422 && /already exists/i.test(message)
}

const validateBranchName = (value: string): string => {
  if (
    value.length === 0 ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("//") ||
    value.includes("..") ||
    value.includes("@{") ||
    value.endsWith(".lock") ||
    /[\u0000-\u001f\u007f\s~^:?*[\\]/.test(value)
  ) {
    throw new Error(`Invalid branch '${value}'. Use a normal branch name like main or shitrat/update-notes.`)
  }
  return value
}

const normalizeGitRef = (value: string): string => {
  const trimmed = value.trim()
  if (trimmed.startsWith("refs/heads/")) {
    return validateBranchName(trimmed.slice("refs/heads/".length))
  }
  if (trimmed.startsWith("heads/")) return validateBranchName(trimmed.slice("heads/".length))
  return validateBranchName(trimmed)
}

interface BranchHead {
  readonly headSha: string | undefined
  readonly createdBranch: boolean
  readonly repositoryEmpty: boolean
}

interface CommitBranchBase {
  readonly headSha: string | undefined
  readonly branchExists: boolean
  readonly repositoryEmpty: boolean
}

const repositoryHasNoRefs = async (
  octokit: GitHubOctokit,
  repoRef: ReturnType<typeof parseRepo>,
  targetBranch: string,
): Promise<boolean> => {
  try {
    await octokit.rest.git.getRef({
      owner: repoRef.owner,
      repo: repoRef.repo,
      ref: `heads/${targetBranch}`,
    })
    return false
  } catch (error) {
    if (isEmptyRepositoryError(error)) return true
    if (isNotFoundError(error)) return false
    throw error
  }
}

const ensureBranch = (
  octokit: GitHubOctokit,
  repoRef: ReturnType<typeof parseRepo>,
  targetBranch: string,
  createBranchFrom: Option.Option<string>,
): Effect.Effect<BranchHead, Error> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const branch = await octokit.rest.repos.getBranch({
          owner: repoRef.owner,
          repo: repoRef.repo,
          branch: targetBranch,
        })
        return { headSha: branch.data.commit.sha, createdBranch: false, repositoryEmpty: false }
      } catch (error) {
        if (!isNotFoundError(error)) throw error

        const base = optionToUndefined(createBranchFrom)
        if (!base) {
          if (await repositoryHasNoRefs(octokit, repoRef, targetBranch)) {
            return { headSha: undefined, createdBranch: true, repositoryEmpty: true }
          }
          throw new Error(
            `Branch '${targetBranch}' does not exist. Pass --create-branch-from <base-branch> to create it.`,
          )
        }

        const baseBranch = normalizeGitRef(base)
        const baseRef = await octokit.rest.git.getRef({
          owner: repoRef.owner,
          repo: repoRef.repo,
          ref: `heads/${baseBranch}`,
        })

        try {
          await octokit.rest.git.createRef({
            owner: repoRef.owner,
            repo: repoRef.repo,
            ref: `refs/heads/${targetBranch}`,
            sha: baseRef.data.object.sha,
          })
          return { headSha: baseRef.data.object.sha, createdBranch: true, repositoryEmpty: false }
        } catch (createError) {
          if (!isAlreadyExistsError(createError)) throw createError
          const branch = await octokit.rest.repos.getBranch({
            owner: repoRef.owner,
            repo: repoRef.repo,
            branch: targetBranch,
          })
          return { headSha: branch.data.commit.sha, createdBranch: false, repositoryEmpty: false }
        }
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

const resolveBranchBase = (
  octokit: GitHubOctokit,
  repoRef: ReturnType<typeof parseRepo>,
  targetBranch: string,
  createBranchFrom: Option.Option<string>,
): Effect.Effect<CommitBranchBase, Error> =>
  Effect.tryPromise({
    try: async () => {
      try {
        const branch = await octokit.rest.repos.getBranch({
          owner: repoRef.owner,
          repo: repoRef.repo,
          branch: targetBranch,
        })
        return { headSha: branch.data.commit.sha, branchExists: true, repositoryEmpty: false }
      } catch (error) {
        if (!isNotFoundError(error)) throw error

        const base = optionToUndefined(createBranchFrom)
        if (!base) {
          if (await repositoryHasNoRefs(octokit, repoRef, targetBranch)) {
            return { headSha: undefined, branchExists: false, repositoryEmpty: true }
          }
          throw new Error(
            `Branch '${targetBranch}' does not exist. Pass --create-branch-from <base-branch> to create it.`,
          )
        }

        const baseBranch = normalizeGitRef(base)
        const baseRef = await octokit.rest.git.getRef({
          owner: repoRef.owner,
          repo: repoRef.repo,
          ref: `heads/${baseBranch}`,
        })
        return { headSha: baseRef.data.object.sha, branchExists: false, repositoryEmpty: false }
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

const findDuplicateRepoPath = (files: readonly PreparedCommitFile[]): string | undefined => {
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file.repoPath)) return file.repoPath
    seen.add(file.repoPath)
  }
  return undefined
}

const preflightRepoPath = async (
  octokit: GitHubOctokit,
  repoRef: ReturnType<typeof parseRepo>,
  ref: string,
  repoPath: string,
): Promise<void> => {
  const parts = repoPath.split("/")
  for (let index = 0; index < parts.length; index += 1) {
    const candidate = parts.slice(0, index + 1).join("/")
    const isLeaf = index === parts.length - 1
    try {
      const existing = await octokit.rest.repos.getContent({
        owner: repoRef.owner,
        repo: repoRef.repo,
        path: candidate,
        ref,
      })

      if (!isLeaf) {
        if (!Array.isArray(existing.data)) {
          throw new Error(
            `Repository parent path '${candidate}' exists but is not a directory.`,
          )
        }
        continue
      }

      if (Array.isArray(existing.data)) {
        throw new Error(`Repository path '${repoPath}' exists as a directory.`)
      }
      if (existing.data.type !== "file") {
        throw new Error(
          `Repository path '${repoPath}' exists but is ${existing.data.type}, not a file.`,
        )
      }
    } catch (error) {
      if (isNotFoundError(error)) return
      throw error
    }
  }
}

const runGit = async (
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: Record<string, string> },
): Promise<string> => {
  const result = await runGitDetailed(args, options)
  return result.stdout.trim()
}

const runGitDetailed = async (
  args: readonly string[],
  options: { readonly cwd: string; readonly env?: Record<string, string> },
): Promise<{ readonly stdout: string; readonly stderr: string }> => {
  const proc = Bun.spawn(["git", ...args], {
    cwd: options.cwd,
    env: gitEnvironment(options.env),
    stdout: "pipe",
    stderr: "pipe",
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (exitCode !== 0) {
    throw new Error(`git ${args[0] ?? "command"} failed: ${stderr || stdout}`.trim())
  }
  return { stdout, stderr }
}

const writeGitAskpass = async (authDir: string): Promise<string> => {
  const askpassPath = path.join(authDir, "askpass.sh")
  await writeFile(
    askpassPath,
    "#!/bin/sh\ncase \"$1\" in\n  *Username*) printf '%s\\n' x-access-token ;;\n  *) printf '%s\\n' \"$SHITRAT_GITHUB_TOKEN\" ;;\nesac\n",
    { mode: 0o700 },
  )
  return askpassPath
}

interface EmptyRepositoryCommitResult {
  readonly sha: string
  readonly html_url: string
}

const commitFilesToEmptyRepository = (
  repoRef: ReturnType<typeof parseRepo>,
  targetBranch: string,
  message: string,
  preparedFiles: readonly PreparedCommitFile[],
  installationToken: string,
): Effect.Effect<EmptyRepositoryCommitResult, Error> =>
  Effect.tryPromise({
    try: async () => {
      const repoDir = await mkdtemp(path.join(tmpdir(), "shitrat-empty-repo-"))
      const authDir = await mkdtemp(path.join(tmpdir(), "shitrat-git-auth-"))
      let askpassPath = ""

      try {
        for (const prepared of preparedFiles) {
          const targetPath = path.resolve(repoDir, prepared.repoPath)
          const relative = path.relative(repoDir, targetPath)
          if (relative.startsWith("..") || path.isAbsolute(relative)) {
            throw new Error(`Invalid repository path '${prepared.repoPath}'.`)
          }
          await mkdir(path.dirname(targetPath), { recursive: true })
          const mode = prepared.gitMode === "100755" ? 0o755 : 0o644
          await writeFile(targetPath, Buffer.from(prepared.base64, "base64"), { mode })
          if (prepared.gitMode === "100755") await chmod(targetPath, mode)
        }

        if (!isCellPlaceholder(installationToken)) askpassPath = await writeGitAskpass(authDir)

        await runGit(["init", "-b", targetBranch], { cwd: repoDir })
        await runGit(["config", "user.name", "shitratgit[bot]"], { cwd: repoDir })
        await runGit(
          ["config", "user.email", "286405550+shitratgit[bot]@users.noreply.github.com"],
          { cwd: repoDir },
        )
        await runGit(["add", "--", "."], { cwd: repoDir })
        await runGit(["commit", "-m", message], {
          cwd: repoDir,
          env: {
            GIT_AUTHOR_NAME: "shitratgit[bot]",
            GIT_AUTHOR_EMAIL: "286405550+shitratgit[bot]@users.noreply.github.com",
            GIT_COMMITTER_NAME: "shitratgit[bot]",
            GIT_COMMITTER_EMAIL: "286405550+shitratgit[bot]@users.noreply.github.com",
          },
        })
        const sha = await runGit(["rev-parse", "HEAD"], { cwd: repoDir })
        const pushArgs = ["push", `https://github.com/${repoRef.owner}/${repoRef.repo}.git`, `HEAD:refs/heads/${targetBranch}`]
        if (isCellPlaceholder(installationToken)) {
          await runCellGit({ args: pushArgs, cwd: repoDir, placeholder: installationToken })
        } else await runGit(
          pushArgs,
          {
            cwd: repoDir,
            env: {
              GIT_ASKPASS: askpassPath,
              GIT_TERMINAL_PROMPT: "0",
              SHITRAT_GITHUB_TOKEN: installationToken,
            },
          },
        )

        return {
          sha,
          html_url: `https://github.com/${repoRef.fullName}/commit/${sha}`,
        }
      } finally {
        await rm(repoDir, { recursive: true, force: true })
        await rm(authDir, { recursive: true, force: true })
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

export const installationsCmd = Command.make("installations", {}, () =>
  Effect.gen(function* () {
    const result = yield* listInstallations
    yield* printSuccess("installations", { count: result.length, installations: result }, [
      {
        command: "status <repo>",
        description: "Verify ShitRat can access a repository",
        params: { repo: { required: true, description: "Repository in owner/repo form" } },
      },
    ])
  }).pipe(
    Effect.catchAll((error) =>
      printFailure(
        "installations",
        error,
        "INSTALLATIONS_FAILED",
        "Verify shitrat_github_app_id and shitrat_github_private_key are present in agent-secrets or env.",
      ),
    ),
  ),
).pipe(Command.withDescription("List ShitRat GitHub App installations"))

export const statusCmd = Command.make("status", { repo: repoArg }, ({ repo }) =>
  Effect.gen(function* () {
    const repoRef = parseRepo(repo)
    const { octokit, token } = yield* createRepoOctokit(repoRef)
    const repository = yield* Effect.tryPromise({
      try: () => octokit.rest.repos.get({ owner: repoRef.owner, repo: repoRef.repo }),
      catch: toError,
    })

    yield* printSuccess(
      `status ${repoRef.fullName}`,
      {
        app: "shitratgit",
        actor: "shitratgit[bot]",
        repo: repository.data.full_name,
        private: repository.data.private,
        default_branch: repository.data.default_branch,
        installation_id: token.installationId,
        token_expires_at: token.expiresAt,
        permissions: token.permissions,
      },
      [
        {
          command: "comment <repo> <number> --body-file <path>",
          description: "Post an issue or PR conversation comment as ShitRat",
          params: {
            repo: { value: repoRef.fullName, required: true },
            number: { description: "Issue or PR number", required: true },
            path: { description: "Markdown body file", required: true },
          },
        },
        {
          command: "reply <repo> <number> <comment-id> --body-file <path>",
          description: "Reply to an inline pull request review comment as ShitRat",
          params: {
            repo: { value: repoRef.fullName, required: true },
            number: { description: "PR number", required: true },
            "comment-id": { description: "Review comment id", required: true },
            path: { description: "Markdown body file", required: true },
          },
        },
        {
          command: "edit-pr <repo> <number> [--title <title>] [--body-file <path>] [--base <branch>] [--state open|closed]",
          description: "Edit pull request metadata as ShitRat",
          params: { repo: { value: repoRef.fullName, required: true }, number: { description: "PR number", required: true } },
        },
        {
          command: "review <repo> <number> --event <event> --body-file <path>",
          description: "Create a pull request review as ShitRat",
          params: {
            repo: { value: repoRef.fullName, required: true },
            number: { description: "PR number", required: true },
            event: { enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"], default: "COMMENT" },
            path: { description: "Markdown body file", required: true },
          },
        },
        {
          command: "commit-file <repo> --branch <branch> --message <message> --file <file> [--path <path>] [--dry-run]",
          description: "Commit one local file to GitHub as ShitRat",
          params: {
            repo: { value: repoRef.fullName, required: true },
            branch: { default: repository.data.default_branch ?? "main" },
            message: { description: "Git commit message", required: true },
            file: { description: "Local file to commit", required: true },
            path: { description: "Target repository path" },
          },
        },
        {
          command: "commit-files <repo> --branch <branch> --message <message> --file <file> [--file <file>...] [--dry-run]",
          description: "Atomically commit multiple local files to GitHub as ShitRat",
          params: {
            repo: { value: repoRef.fullName, required: true },
            branch: { default: repository.data.default_branch ?? "main" },
            message: { description: "Git commit message", required: true },
            file: { description: "Repeat --file for each local file", required: true },
          },
        },
        {
          command: "push <repo> [--branch <name>] [--repo-dir <path>] [--allow-any-author] [--allow-public-path <glob>]... [--dry-run]",
          description: "Push existing local commits with ShitRat GitHub App auth",
          params: {
            repo: { value: repoRef.fullName, required: true },
            branch: { description: "Defaults to the checked-out branch" },
            "repo-dir": { default: process.cwd() },
          },
        },
      ],
    )
  }).pipe(
    Effect.catchAll((error) =>
      printFailure(
        `status ${repo}`,
        error,
        "STATUS_FAILED",
        "Check that the app is installed on the repo owner and the repo name is owner/repo.",
      ),
    ),
  ),
).pipe(Command.withDescription("Verify ShitRat GitHub App access to a repo"))

export const createReviewCommentReply = (
  octokit: Pick<GitHubOctokit["rest"]["pulls"], "createReplyForReviewComment">,
  input: { owner: string; repo: string; pull_number: number; comment_id: number; body: string },
) => octokit.createReplyForReviewComment(input)

export const updatePullRequest = (
  octokit: Pick<GitHubOctokit["rest"]["pulls"], "update">,
  input: {
    owner: string
    repo: string
    pull_number: number
    title?: string
    body?: string
    base?: string
    state?: "open" | "closed"
  },
) => octokit.update(input)

export const commentCmd = Command.make(
  "comment",
  { repo: repoArg, number: issueNumberArg, body: bodyOption, bodyFile: bodyFileOption },
  ({ repo, number, body, bodyFile }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const bodyText = yield* readBody(`comment ${repoRef.fullName} ${number}`, body, bodyFile)
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const comment = yield* Effect.tryPromise(() =>
        octokit.rest.issues.createComment({
          owner: repoRef.owner,
          repo: repoRef.repo,
          issue_number: number,
          body: bodyText,
        }),
      )

      yield* printSuccess(
        `comment ${repoRef.fullName} ${number}`,
        {
          repo: repoRef.fullName,
          number,
          url: comment.data.html_url,
          author: comment.data.user?.login,
          installation_id: token.installationId,
        },
        [
          {
            command: "comment <repo> <number> --body-file <path>",
            description: "Post another issue or PR conversation comment as ShitRat",
            params: {
              repo: { value: repoRef.fullName, required: true },
              number: { value: number, required: true },
              path: { required: true, description: "Markdown body file" },
            },
          },
        ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `comment ${repo} ${number}`,
          error,
          "COMMENT_FAILED",
          "Verify Issues: write permission, installation access to the repo, and that the issue/PR number exists.",
        ),
      ),
    ),
).pipe(Command.withDescription("Post an issue or PR conversation comment as ShitRat"))

export const replyCmd = Command.make(
  "reply",
  { repo: repoArg, number: issueNumberArg, commentId: commentIdArg, body: bodyOption, bodyFile: bodyFileOption, dryRun: dryRunOption },
  ({ repo, number, commentId, body, bodyFile, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const command = `reply ${repoRef.fullName} ${number} ${commentId}`
      const bodyText = yield* readBody(command, body, bodyFile)
      if (dryRun) {
        yield* printSuccess(command, {
          dry_run: true,
          repo: repoRef.fullName,
          number,
          comment_id: commentId,
          body: bodyText,
          github_write: false,
        })
        return
      }
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const response = yield* Effect.tryPromise(() => createReviewCommentReply(octokit.rest.pulls, {
        owner: repoRef.owner,
        repo: repoRef.repo,
        pull_number: number,
        comment_id: commentId,
        body: bodyText,
      }))
      yield* printSuccess(command, {
        repo: repoRef.fullName,
        number,
        comment_id: response.data.id,
        url: response.data.html_url,
        author: response.data.user?.login,
        installation_id: token.installationId,
      })
    }).pipe(Effect.catchAll((error) =>
      printFailure(`reply ${repo} ${number} ${commentId}`, error, "REPLY_FAILED",
        "Verify Pull requests: write permission and that the review comment belongs to this pull request."),
    )),
).pipe(Command.withDescription("Reply to a pull request review comment as ShitRat"))

export const createPrCmd = Command.make(
  "create-pr",
  {
    repo: repoArg,
    title: titleOption,
    head: headOption,
    base: baseOption,
    body: bodyOption,
    bodyFile: bodyFileOption,
    draft: draftOption,
    dryRun: dryRunOption,
  },
  ({ repo, title, head, base, body, bodyFile, draft, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const baseBranch = normalizeGitRef(base)
      const headBranch = normalizeGitRef(head)
      const bodyText = yield* readOptionalBody(body, bodyFile)
      const command = `create-pr ${repoRef.fullName}`

      if (dryRun) {
        yield* printSuccess(
          command,
          {
            dry_run: true,
            repo: repoRef.fullName,
            title,
            head: headBranch,
            base: baseBranch,
            draft,
            body_present: Boolean(bodyText),
            github_write: false,
          },
          [
            {
              command: "create-pr <repo> --title <title> --head <branch> --base <branch> --body-file <path>",
              description: "Open this pull request as ShitRat after review",
              params: {
                repo: { value: repoRef.fullName, required: true },
                title: { value: title, required: true },
                head: { value: headBranch, required: true },
                base: { value: baseBranch, default: "main" },
                path: { description: "Markdown body file" },
              },
            },
          ],
        )
        return
      }

      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const pull = yield* Effect.tryPromise({
        try: () =>
          octokit.rest.pulls.create({
            owner: repoRef.owner,
            repo: repoRef.repo,
            title,
            head: headBranch,
            base: baseBranch,
            ...(bodyText ? { body: bodyText } : {}),
            draft,
            maintainer_can_modify: true,
          }),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })

      const attest = yield* Effect.promise(() => attestPushedSha(repoRef.fullName, pull.data.head.sha, { command: "create-pr" }))

      yield* printSuccess(
        command,
        {
          repo: repoRef.fullName,
          number: pull.data.number,
          url: pull.data.html_url,
          state: pull.data.state,
          draft: pull.data.draft,
          title: pull.data.title,
          head: pull.data.head.ref,
          base: pull.data.base.ref,
          author: pull.data.user?.login,
          actor: "shitratgit[bot]",
          installation_id: token.installationId,
          ...withAttest(attest),
        },
        [
          {
            command: "comment <repo> <number> --body-file <path>",
            description: "Add a follow-up PR comment as ShitRat",
            params: {
              repo: { value: repoRef.fullName, required: true },
              number: { value: pull.data.number, required: true },
              path: { required: true, description: "Markdown body file" },
            },
          },
          {
            command: "merge-pr <repo> <number> --method squash --dry-run",
            description: "Preview merging this pull request as ShitRat",
            params: {
              repo: { value: repoRef.fullName, required: true },
              number: { value: pull.data.number, required: true },
              method: { enum: ["merge", "squash", "rebase"], default: "squash" },
            },
          },
        ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `create-pr ${repo}`,
          error,
          "CREATE_PR_FAILED",
          "Verify Pull requests: write permission, installation access, branch names, and that the head branch has commits not in base. Use --dry-run first if unsure.",
          [
            {
              command: "create-pr <repo> --title <title> --head <branch> --base <branch> --body-file <path> [--dry-run]",
              description: "Preview or retry opening a pull request as ShitRat",
              params: {
                repo: { value: repo, required: true },
                title: { required: true },
                head: { required: true },
                base: { default: "main" },
                path: { description: "Markdown body file" },
              },
            },
          ],
        ),
      ),
    ),
).pipe(Command.withDescription("Open a pull request as ShitRat"))

export const mergePrCmd = Command.make(
  "merge-pr",
  {
    repo: repoArg,
    number: issueNumberArg,
    method: mergeMethodOption,
    commitTitle: commitTitleOption,
    commitMessage: commitMessageOption,
    dryRun: dryRunOption,
  },
  ({ repo, number, method, commitTitle, commitMessage, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const command = `merge-pr ${repoRef.fullName} ${number}`
      const resolvedCommitTitle = optionToUndefined(commitTitle)
      const resolvedCommitMessage = optionToUndefined(commitMessage)

      if (dryRun) {
        yield* printSuccess(
          command,
          {
            dry_run: true,
            repo: repoRef.fullName,
            number,
            method,
            commit_title: resolvedCommitTitle,
            commit_message_present: Boolean(resolvedCommitMessage),
            github_write: false,
          },
          [
            {
              command: "merge-pr <repo> <number> --method <method>",
              description: "Merge this pull request as ShitRat after policy approval",
              params: {
                repo: { value: repoRef.fullName, required: true },
                number: { value: number, required: true },
                method: { value: method, enum: ["merge", "squash", "rebase"], default: "squash" },
              },
            },
          ],
        )
        return
      }

      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const merged = yield* Effect.tryPromise({
        try: () =>
          octokit.rest.pulls.merge({
            owner: repoRef.owner,
            repo: repoRef.repo,
            pull_number: number,
            merge_method: method,
            ...(resolvedCommitTitle ? { commit_title: resolvedCommitTitle } : {}),
            ...(resolvedCommitMessage ? { commit_message: resolvedCommitMessage } : {}),
          }),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })

      yield* printSuccess(
        command,
        {
          repo: repoRef.fullName,
          number,
          merged: merged.data.merged,
          message: merged.data.message,
          sha: merged.data.sha,
          method,
          actor: "shitratgit[bot]",
          installation_id: token.installationId,
        },
        [
          {
            command: "status <repo>",
            description: "Verify ShitRat still has access to this repository",
            params: { repo: { value: repoRef.fullName, required: true } },
          },
        ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        isMergeQueueRequired(error)
          ? printFailure(
              `merge-pr ${repo} ${number}`,
              `${errorMessage(error)} Use enqueue-pr: this branch requires the merge queue.`,
              "MERGE_QUEUE_REQUIRED",
              "This base branch only merges through its merge queue. Use enqueue-pr instead of merge-pr.",
              [
                {
                  command: "enqueue-pr <repo> <number> --dry-run",
                  description: "Preview adding this pull request to the merge queue as ShitRat",
                  params: {
                    repo: { value: repo, required: true },
                    number: { value: number, required: true },
                  },
                },
              ],
            )
          : printFailure(
          `merge-pr ${repo} ${number}`,
          error,
          "MERGE_PR_FAILED",
          "Verify Pull requests: write permission, branch protection, review requirements, mergeability, and project policy approval. Use --dry-run first if unsure.",
          [
            {
              command: "merge-pr <repo> <number> --method squash --dry-run",
              description: "Preview or retry merging a pull request as ShitRat",
              params: {
                repo: { value: repo, required: true },
                number: { value: number, required: true },
                method: { enum: ["merge", "squash", "rebase"], default: "squash" },
              },
            },
          ],
        ),
      ),
    ),
).pipe(Command.withDescription("Merge a pull request as ShitRat"))

const releaseDryRunOption = Options.boolean("dry-run").pipe(
  Options.withDescription("Preview after read-only preflight (the default); never create a tag or release"),
)
const releaseYesOption = Options.boolean("yes").pipe(
  Options.withDescription("Confirm this tag or release write; cannot be combined with --dry-run"),
)
const releaseWriteFailure = (command: string, error: unknown, code: string) =>
  Effect.gen(function* () {
    process.exitCode = 1
    yield* printFailure(command, error, error instanceof GitHubReleaseError ? error.code : code,
      "Verify repository Contents: write access and the inputs. Inspect existing tags/releases before retrying; no rollback is attempted.",
      [{ command: "status <repo>", description: "Check the App's repository access" }])
  })

export const tagCmd = Command.make(
  "tag",
  {
    repo: repoArg,
    name: Options.text("name").pipe(Options.withDescription("New tag name (not a full ref)")),
    target: Options.text("target").pipe(Options.withDescription("Existing full 40-character commit SHA")),
    message: Options.text("message").pipe(Options.withDescription("Annotation; defaults to the tag name"), Options.optional),
    dryRun: releaseDryRunOption, yes: releaseYesOption,
  },
  ({ repo, name, target, message, dryRun, yes }) =>
    Effect.gen(function* () {
      if (dryRun && yes) return yield* Effect.fail(new GitHubReleaseError("INVALID_CONFIRMATION", "Use either --dry-run or --yes, not both."))
      const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: toError })
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const result = yield* Effect.tryPromise({
        try: () => createAnnotatedTag(octokit, repoRef, { name, target, message: optionToUndefined(message) }, !yes),
        catch: toError,
      })
      yield* printSuccess(`tag ${repoRef.fullName}`, {
        ...result, repo: repoRef.fullName, dry_run: !yes, github_write: result.created,
        actor: "shitratgit[bot]", installation_id: token.installationId,
      }, [...(!result.created ? [{
        command: "tag <repo> --name <name> --target <target> --message <message> --yes",
        description: "Create this annotated tag only after approving the preview; existing tags are refused",
        params: { repo: { value: repoRef.fullName }, name: { value: name }, target: { value: target }, message: { value: optionToUndefined(message) ?? name } },
      }] : []), {
        command: "release <repo> --tag <tag> --dry-run",
        description: "Preview a release once the tag exists",
        params: { repo: { value: repoRef.fullName }, tag: { value: name } },
      }])
    }).pipe(Effect.catchAll((error) => releaseWriteFailure(`tag ${repo}`, error, "TAG_FAILED"))),
).pipe(Command.withDescription("Create an annotated tag as ShitRat; dry-run by default, never overwrite"))

export const releaseCmd = Command.make(
  "release",
  {
    repo: repoArg,
    tag: Options.text("tag").pipe(Options.withDescription("Existing tag; never created implicitly")),
    title: Options.text("title").pipe(Options.withDescription("Release title; defaults to the tag name"), Options.optional),
    notesFile: Options.text("notes-file").pipe(Options.withDescription("Path to release notes"), Options.optional),
    generateNotes: Options.boolean("generate-notes").pipe(Options.withDescription("Ask GitHub to generate release notes on creation")),
    draft: Options.boolean("draft"), prerelease: Options.boolean("prerelease"),
    dryRun: releaseDryRunOption, yes: releaseYesOption,
  },
  ({ repo, tag, title, notesFile, generateNotes, draft, prerelease, dryRun, yes }) =>
    Effect.gen(function* () {
      if (dryRun && yes) return yield* Effect.fail(new GitHubReleaseError("INVALID_CONFIRMATION", "Use either --dry-run or --yes, not both."))
      const file = optionToUndefined(notesFile)
      if (file !== undefined && generateNotes) return yield* Effect.fail(new GitHubReleaseError("INVALID_RELEASE_NOTES", "Use either --notes-file or --generate-notes, not both."))
      const notes = file === undefined ? undefined : yield* Effect.tryPromise({ try: () => Bun.file(file).text(), catch: toError })
      const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: toError })
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const result = yield* Effect.tryPromise({
        try: () => createGitHubRelease(octokit, repoRef, { tag, title: optionToUndefined(title), notes, generateNotes, draft, prerelease }, !yes),
        catch: toError,
      })
      yield* printSuccess(`release ${repoRef.fullName}`, {
        ...result, repo: repoRef.fullName, dry_run: !yes, github_write: result.created,
        actor: "shitratgit[bot]", installation_id: token.installationId,
      }, [{
        command: result.created ? "status <repo>" : `release <repo> --tag <tag> --title <title>${file === undefined ? "" : " --notes-file <notes-file>"}${generateNotes ? " --generate-notes" : ""}${draft ? " --draft" : ""}${prerelease ? " --prerelease" : ""} --yes`,
        description: result.created ? "Check repository access after release creation" : "Create this release only after approving the preview",
        params: result.created ? { repo: { value: repoRef.fullName } } : {
          repo: { value: repoRef.fullName }, tag: { value: tag }, title: { value: optionToUndefined(title) ?? tag },
          ...(file === undefined ? {} : { "notes-file": { value: file } }),
        },
      }])
    }).pipe(Effect.catchAll((error) => releaseWriteFailure(`release ${repo}`, error, "RELEASE_FAILED"))),
).pipe(Command.withDescription("Create a GitHub release for an existing tag; dry-run by default"))

export const readyPrCmd = Command.make(
  "ready-pr",
  { repo: repoArg, number: issueNumberArg, dryRun: readDryRunOption },
  ({ repo, number, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const command = `ready-pr ${repoRef.fullName} ${number}`
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const ready = yield* Effect.tryPromise({
        try: () => readyPullRequest(octokit.graphql, { owner: repoRef.owner, repo: repoRef.repo, number }, dryRun),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      yield* printSuccess(
        command,
        {
          ...ready,
          repo: repoRef.fullName,
          dry_run: dryRun,
          github_write: ready.changed,
          ...(dryRun ? {} : { actor: "shitratgit[bot]", installation_id: token.installationId }),
        },
        [
          ...(dryRun && ready.was_draft
            ? [
                {
                  command: "ready-pr <repo> <number>",
                  description: "Mark this draft ready for review as ShitRat",
                  params: { repo: { value: repoRef.fullName, required: true }, number: { value: number, required: true } },
                },
              ]
            : []),
          {
            command: "enqueue-pr <repo> <number> --dry-run",
            description: "Preview adding this pull request to the merge queue",
            params: { repo: { value: repoRef.fullName, required: true }, number: { value: number, required: true } },
          },
        ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `ready-pr ${repo} ${number}`,
          error,
          "READY_PR_FAILED",
          "Verify Pull requests: write permission, that the pull request exists and is open.",
        ),
      ),
    ),
).pipe(Command.withDescription("Mark a draft pull request ready for review as ShitRat"))

export const enqueuePrCmd = Command.make(
  "enqueue-pr",
  { repo: repoArg, number: issueNumberArg, method: queueMethodOption, dryRun: readDryRunOption },
  ({ repo, number, method, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const command = `enqueue-pr ${repoRef.fullName} ${number}`
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const queued = yield* Effect.tryPromise({
        try: () =>
          enqueuePullRequest(
            octokit.graphql,
            { owner: repoRef.owner, repo: repoRef.repo, number },
            optionToUndefined(method),
            dryRun,
          ),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      yield* printSuccess(
        command,
        {
          ...queued,
          repo: repoRef.fullName,
          dry_run: dryRun,
          github_write: queued.enqueued,
          ...(dryRun ? {} : { actor: "shitratgit[bot]", installation_id: token.installationId }),
        },
        dryRun && !queued.already_queued
          ? [
              {
                command: "enqueue-pr <repo> <number>",
                description: "Add this pull request to the merge queue as ShitRat",
                params: { repo: { value: repoRef.fullName, required: true }, number: { value: number, required: true } },
              },
            ]
          : [
              {
                command: "enqueue-pr <repo> <number> --dry-run",
                description: "Re-read this pull request's queue position and state",
                params: { repo: { value: repoRef.fullName, required: true }, number: { value: number, required: true } },
              },
            ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `enqueue-pr ${repo} ${number}`,
          error,
          "ENQUEUE_PR_FAILED",
          "The pull request must be open, not a draft, free of conflicts, and its base branch must have a merge queue. Without a queue, use merge-pr.",
          [
            {
              command: "enqueue-pr <repo> <number> --dry-run",
              description: "Re-check whether this pull request can be queued",
              params: { repo: { value: repo, required: true }, number: { value: number, required: true } },
            },
          ],
        ),
      ),
    ),
).pipe(Command.withDescription("Add a pull request to its base branch's merge queue as ShitRat"))

export const convertToDraftCmd = Command.make(
  "convert-to-draft",
  { repo: repoArg, number: issueNumberArg, dryRun: readDryRunOption },
  ({ repo, number, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const command = `convert-to-draft ${repoRef.fullName} ${number}`
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const draft = yield* Effect.tryPromise({
        try: () => convertPullRequestToDraft(octokit.graphql, { owner: repoRef.owner, repo: repoRef.repo, number }, dryRun),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      yield* printSuccess(
        command,
        {
          ...draft,
          repo: repoRef.fullName,
          dry_run: dryRun,
          github_write: draft.changed,
          ...(dryRun ? {} : { actor: "shitratgit[bot]", installation_id: token.installationId }),
        },
        dryRun && !draft.was_draft
          ? [
              {
                command: "convert-to-draft <repo> <number>",
                description: "Convert this pull request to a draft as ShitRat",
                params: { repo: { value: repoRef.fullName, required: true }, number: { value: number, required: true } },
              },
            ]
          : [
              {
                command: "ready-pr <repo> <number> --dry-run",
                description: "Preview marking this draft ready for review again",
                params: { repo: { value: repoRef.fullName, required: true }, number: { value: number, required: true } },
              },
            ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `convert-to-draft ${repo} ${number}`,
          error,
          "CONVERT_TO_DRAFT_FAILED",
          "Verify Pull requests: write permission, that the pull request exists and is open.",
        ),
      ),
    ),
).pipe(Command.withDescription("Convert a pull request to a draft as ShitRat; this also takes it out of the merge queue"))

export const labelCmd = Command.make(
  "label",
  { repo: repoArg, number: issueNumberArg, add: addLabelOption, remove: removeLabelOption, dryRun: labelDryRunOption },
  ({ repo, number, add, remove, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const command = `label ${repoRef.fullName} ${number}`
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const labeled = yield* Effect.tryPromise({
        try: () => labelIssue(octokit.rest.issues, { owner: repoRef.owner, repo: repoRef.repo, number }, add, remove, dryRun),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      const labelFlags = [...labeled.add.map((label) => `--add "${label}"`), ...labeled.remove.map((label) => `--remove "${label}"`)]
      yield* printSuccess(
        command,
        {
          ...labeled,
          repo: repoRef.fullName,
          dry_run: dryRun,
          github_write: labeled.changed,
          ...(dryRun ? {} : { actor: "shitratgit[bot]", installation_id: token.installationId }),
        },
        dryRun && labelFlags.length > 0
          ? [
              {
                command: `label <repo> <number> ${labelFlags.join(" ")}`,
                description: "Apply these label changes as ShitRat",
                params: { repo: { value: repoRef.fullName, required: true }, number: { value: number, required: true } },
              },
            ]
          : [],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `label ${repo} ${number}`,
          error,
          "LABEL_FAILED",
          "Verify Issues: write permission, that the issue or pull request exists, and that each --add label exists in the repository.",
        ),
      ),
    ),
).pipe(Command.withDescription("Add and remove labels on an issue or pull request as ShitRat"))

export const setStatusCmd = Command.make(
  "set-status",
  {
    repo: repoArg,
    sha: shaArg,
    state: commitStateOption,
    context: statusContextOption,
    description: statusDescriptionOption,
    targetUrl: targetUrlOption,
    dryRun: statusDryRunOption,
  },
  ({ repo, sha, state, context, description, targetUrl, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const command = `set-status ${repoRef.fullName} ${sha}`
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const resolvedTargetUrl = optionToUndefined(targetUrl)
      const status = yield* Effect.tryPromise({
        try: () =>
          setCommitStatus(
            octokit.rest.repos,
            { owner: repoRef.owner, repo: repoRef.repo },
            { sha, state, context, description, targetUrl: resolvedTargetUrl },
            dryRun,
          ),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      yield* printSuccess(
        command,
        {
          ...status,
          repo: repoRef.fullName,
          dry_run: dryRun,
          github_write: status.changed,
          ...(dryRun ? {} : { actor: "shitratgit[bot]", installation_id: token.installationId }),
        },
        dryRun
          ? [
              {
                command: "set-status <repo> <sha> --state <state> --context <context> --description <description>",
                description: "Create this commit status as ShitRat",
                params: {
                  repo: { value: repoRef.fullName, required: true },
                  sha: { value: status.sha, required: true },
                  state: { value: status.state, enum: ["pending", "success", "failure", "error"], required: true },
                  context: { value: status.context, required: true },
                  description: { value: status.description, required: true },
                  ...(resolvedTargetUrl !== undefined ? { "target-url": { value: resolvedTargetUrl } } : {}),
                },
              },
            ]
          : [],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `set-status ${repo} ${sha}`,
          error,
          "SET_STATUS_FAILED",
          "Verify Commit statuses: write permission, that the sha names one commit in the repository, and that --description is at most 140 characters.",
        ),
      ),
    ),
).pipe(Command.withDescription("Create a commit status on a sha as ShitRat"))

const runLogActions = (repo: string, runs: readonly { id: number; name: string; app: string | null }[]): NextAction[] =>
  runs
    .filter((run) => run.app === "github-actions")
    .map((run) => ({
      command: "run-log <repo> <job-id>",
      description: `Read the log of the failing job "${run.name}"`,
      params: { repo: { value: repo, required: true }, "job-id": { value: run.id, required: true } },
    }))

export const checksCmd = Command.make("checks", { repo: repoArg, sha: checksShaArg }, ({ repo, sha }) =>
  Effect.gen(function* () {
    const repoRef = parseRepo(repo)
    const { octokit } = yield* createRepoOctokit(repoRef)
    const checks = yield* Effect.tryPromise({
      try: () => readChecks(octokit, { owner: repoRef.owner, repo: repoRef.repo }, sha),
      catch: toError,
    })
    const failingRuns = checks.check_runs.filter(isFailingRun)
    yield* printSuccess(`checks ${repoRef.fullName} ${sha}`, { repo: repoRef.fullName, ...checks }, [
      ...runLogActions(repoRef.fullName, failingRuns),
      ...(checks.summary.verdict === "pending"
        ? [
            {
              command: "checks <repo> <sha>",
              description: "Read the checks again once the pending ones finish",
              params: { repo: { value: repoRef.fullName, required: true }, sha: { value: checks.sha, required: true } },
            },
          ]
        : []),
    ])
  }).pipe(
    Effect.catchAll((error) =>
      printCiFailure(
        `checks ${repo} ${sha}`,
        error,
        "CHECKS_FAILED",
        "Verify the sha exists in the repository and the shitratgit app has Checks: read and Commit statuses: read.",
      ),
    ),
  ),
).pipe(Command.withDescription("Read every check run and the combined commit status for a sha as ShitRat"))

export const prStatusCmd = Command.make("pr-status", { repo: repoArg, number: issueNumberArg }, ({ repo, number }) =>
  Effect.gen(function* () {
    const repoRef = parseRepo(repo)
    const { octokit } = yield* createRepoOctokit(repoRef)
    const status = yield* Effect.tryPromise({
      try: () => readPullRequestStatus(octokit, { owner: repoRef.owner, repo: repoRef.repo }, number),
      catch: toError,
    })
    yield* printSuccess(`pr-status ${repoRef.fullName} ${number}`, { repo: repoRef.fullName, ...status }, [
      {
        command: "checks <repo> <sha>",
        description: "List every check run and commit status on the head sha",
        params: { repo: { value: repoRef.fullName, required: true }, sha: { value: status.head.sha, required: true } },
      },
      ...runLogActions(repoRef.fullName, status.checks.failing_runs),
      ...(status.mergeable === null
        ? [
            {
              command: "pr-status <repo> <number>",
              description: "GitHub is still computing mergeability; read again in a few seconds",
              params: { repo: { value: repoRef.fullName, required: true }, number: { value: number, required: true } },
            },
          ]
        : []),
    ])
  }).pipe(
    Effect.catchAll((error) =>
      printCiFailure(
        `pr-status ${repo} ${number}`,
        error,
        "PR_STATUS_FAILED",
        "Verify the pull request exists and the shitratgit app has Pull requests: read and Checks: read.",
      ),
    ),
  ),
).pipe(Command.withDescription("Read a pull request's mergeability, head sha, draft state, labels and checks summary as ShitRat"))

export const runLogCmd = Command.make("run-log", { repo: repoArg, jobId: jobIdArg, tail: tailOption }, ({ repo, jobId, tail }) =>
  Effect.gen(function* () {
    const repoRef = parseRepo(repo)
    const { octokit } = yield* createRepoOctokit(repoRef)
    const log = yield* Effect.tryPromise({
      try: () => readJobLog(octokit, { owner: repoRef.owner, repo: repoRef.repo }, jobId, tail),
      catch: toError,
    })
    yield* printSuccess(
      `run-log ${repoRef.fullName} ${jobId}`,
      { repo: repoRef.fullName, ...log },
      log.truncated
        ? [
            {
              command: "run-log <repo> <job-id> --tail 0",
              description: `Read the whole log (${log.total_lines} lines)`,
              params: { repo: { value: repoRef.fullName, required: true }, "job-id": { value: jobId, required: true } },
            },
          ]
        : [],
    )
  }).pipe(
    Effect.catchAll((error) =>
      printCiFailure(
        `run-log ${repo} ${jobId}`,
        error,
        "RUN_LOG_FAILED",
        error instanceof CiReadError && error.code === "PERMISSION_DENIED"
          ? "Grant the shitratgit GitHub App Actions: read and accept the permission change on the installation. Do not fall back to a personal token."
          : "Verify the job id belongs to the repository and its logs have not expired.",
      ),
    ),
  ),
).pipe(Command.withDescription("Read a GitHub Actions job log as ShitRat; needs Actions: read on the app"))

export const rerunCmd = Command.make(
  "rerun",
  { repo: repoArg, runId: runIdArg, failed: failedJobsOption, dryRun: rerunDryRunOption },
  ({ repo, runId, failed, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const mode = failed ? "failed" : "all"
      const rerun = yield* Effect.tryPromise({
        try: () => rerunWorkflowRun(octokit, { owner: repoRef.owner, repo: repoRef.repo }, runId, mode, dryRun),
        catch: toError,
      })
      const params = { repo: { value: repoRef.fullName, required: true }, "run-id": { value: runId, required: true } }
      yield* printSuccess(
        `rerun ${repoRef.fullName} ${runId}${failed ? " --failed" : ""}`,
        {
          repo: repoRef.fullName,
          ...rerun,
          dry_run: dryRun,
          github_write: rerun.changed,
          ...(dryRun ? {} : { actor: "shitratgit[bot]", installation_id: token.installationId }),
        },
        dryRun
          ? [{ command: `rerun <repo> <run-id>${failed ? " --failed" : ""}`, description: "Rerun it as ShitRat", params }]
          : [
              ...("attempt_confirmed" in rerun && !rerun.attempt_confirmed
                ? [
                    {
                      command: "rerun <repo> <run-id> --dry-run",
                      description: "GitHub accepted the rerun but has not shown a new run_attempt yet; read the run again",
                      params,
                    },
                  ]
                : []),
              {
                command: "checks <repo> <sha>",
                description: "Watch the rerun's checks on the run's head sha",
                params: { repo: { value: repoRef.fullName, required: true }, sha: { value: rerun.after.head_sha, required: true } },
              },
            ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printCiFailure(
          `rerun ${repo} ${runId}`,
          error,
          "RERUN_FAILED",
          error instanceof CiReadError && error.code === "CONFLICT"
            ? "Wait for the run to finish, then rerun it."
            : "Verify the run id belongs to the repository, the run is under 30 days old, and the shitratgit app has Actions: write.",
        ),
      ),
    ),
).pipe(Command.withDescription("Rerun a GitHub Actions workflow run, or only its failed jobs, as ShitRat"))

export const dispatchCmd = Command.make(
  "dispatch",
  {
    repo: repoArg,
    workflow: Args.text({ name: "workflow" }).pipe(Args.withDescription("Workflow file name (e.g. ci.yml) or numeric id")),
    ref: Options.text("ref").pipe(Options.withDescription("Branch or tag to run the workflow on")),
    input: Options.text("input").pipe(Options.withDescription("Workflow input as key=value; repeat for more"), Options.repeated),
    dryRun: Options.boolean("dry-run").pipe(Options.withDescription("Preview only (the default)")),
    yes: Options.boolean("yes").pipe(Options.withDescription("Start the run; every accepted dispatch starts a new run")),
  },
  ({ repo, workflow, ref, input, dryRun, yes }) =>
    Effect.gen(function* () {
      if (dryRun && yes) return yield* Effect.fail(new CiReadError("INVALID_INPUT", "Use either --dry-run or --yes, not both."))
      const inputs = yield* Effect.try({ try: () => parseDispatchInputs(input), catch: toError })
      const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: toError })
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const result = yield* Effect.tryPromise({
        try: () => dispatchWorkflow(octokit, { owner: repoRef.owner, repo: repoRef.repo }, workflow, ref, inputs, !yes),
        catch: toError,
      })
      const inputFlags = Object.keys(inputs).map((key) => ` --input ${key}=<value>`).join("")
      const params = { repo: { value: repoRef.fullName, required: true }, workflow: { value: workflow, required: true }, ref: { value: ref, required: true } }
      yield* printSuccess(
        `dispatch ${repoRef.fullName} ${workflow}`,
        {
          repo: repoRef.fullName,
          ...result,
          dry_run: !yes,
          github_write: result.changed,
          ...(yes ? { actor: "shitratgit[bot]", installation_id: token.installationId } : {}),
        },
        !result.changed
          ? [{ command: `dispatch <repo> <workflow> --ref <ref>${inputFlags} --yes`, description: "Start one run as ShitRat after approving this preview", params }]
          : result.run === null
            ? [
                {
                  command: "checks <repo> <sha>",
                  description:
                    result.run_id === null
                      ? "GitHub accepted the dispatch without a run id; find the new run on the ref's commit and do not dispatch again"
                      : `GitHub accepted the dispatch as run ${result.run_id} but the readback failed; read it on the ref's commit and do not dispatch again`,
                  params: { repo: { value: repoRef.fullName, required: true }, sha: { value: result.ref_sha, required: true } },
                },
              ]
            : [
                {
                  command: "checks <repo> <sha>",
                  description: "Watch the run's checks on its head sha, then read failing jobs with run-log",
                  params: { repo: { value: repoRef.fullName, required: true }, sha: { value: result.run.head_sha, required: true } },
                },
              ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        error instanceof DispatchUnconfirmedError
          ? printFailure(
              `dispatch ${repo} ${workflow}`,
              error,
              error.code,
              "Do not dispatch again yet: a run may exist. List the workflow's runs on the ref, and dispatch again only if none started after this attempt.",
              [
                {
                  command: "checks <repo> <sha>",
                  description: "Look for a run of this workflow on the ref's commit before any retry",
                  params: { repo: { value: repo, required: true }, sha: { value: error.target.ref_sha, required: true } },
                },
              ],
            )
          : printCiFailure(
          `dispatch ${repo} ${workflow}`,
          error,
          "DISPATCH_FAILED",
          "Verify the workflow file exists on the ref with a workflow_dispatch trigger, inputs match its declared inputs, and the shitratgit app has Actions: write.",
        ),
      ),
    ),
).pipe(Command.withDescription("Start a workflow_dispatch run as ShitRat; preview by default, --yes to start one run"))

export const editPrCmd = Command.make(
  "edit-pr",
  {
    repo: repoArg,
    number: issueNumberArg,
    title: optionalTitleOption,
    body: bodyOption,
    bodyFile: bodyFileOption,
    base: optionalBaseOption,
    state: pullStateOption,
    dryRun: dryRunOption,
  },
  ({ repo, number, title, body, bodyFile, base, state, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const resolvedTitle = optionToUndefined(title)
      const resolvedBase = optionToUndefined(base)
      const resolvedState = optionToUndefined(state)
      const bodyText = yield* readOptionalBody(body, bodyFile)
      if (resolvedTitle === undefined && bodyText === undefined && resolvedBase === undefined && resolvedState === undefined) {
        throw new Error("Provide at least one of --title, --body/--body-file, --base, or --state.")
      }
      const command = `edit-pr ${repoRef.fullName} ${number}`
      const fields = {
        ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        ...(resolvedBase !== undefined ? { base: normalizeGitRef(resolvedBase) } : {}),
        ...(resolvedState !== undefined ? { state: resolvedState } : {}),
      }
      if (dryRun) {
        yield* printSuccess(command, { dry_run: true, repo: repoRef.fullName, number, changed: fields, github_write: false })
        return
      }
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const response = yield* Effect.tryPromise(() => updatePullRequest(octokit.rest.pulls, {
        owner: repoRef.owner,
        repo: repoRef.repo,
        pull_number: number,
        ...fields,
      }))
      yield* printSuccess(command, {
        repo: repoRef.fullName,
        number,
        changed: fields,
        title: response.data.title,
        body: response.data.body,
        base: response.data.base.ref,
        state: response.data.state,
        url: response.data.html_url,
        installation_id: token.installationId,
      })
    }).pipe(Effect.catchAll((error) =>
      printFailure(`edit-pr ${repo} ${number}`, error, "EDIT_PR_FAILED",
        "Verify Pull requests: write permission, that the pull request exists, and that at least one supported field is provided."),
    )),
).pipe(Command.withDescription("Edit a pull request's title, body, base, or state as ShitRat"))

const issueTitleOption = Options.text("title").pipe(Options.withDescription("Issue title"))
const issueAssigneeOption = Options.text("assignee").pipe(
  Options.repeated,
  Options.withDescription("GitHub login; repeat for each assignee"),
)
const issueDryRunOption = Options.boolean("dry-run").pipe(
  Options.withDescription("Preview the request without contacting GitHub"),
)

const githubLogin = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/u

const validateIssueAssignees = (assignees: readonly string[]) => Effect.try({
  try: () => {
    const seen = new Set<string>()
    for (const login of assignees) {
      // The length check is in the pattern; reject a trailing newline explicitly
      // because JavaScript's $ can also match before a final line terminator.
      if (githubLogin.exec(login)?.[0] !== login) throw new Error("Each --assignee must be a valid GitHub login.")
      const key = login.toLowerCase()
      if (seen.has(key)) throw new Error("Do not repeat an --assignee login (case-insensitive).")
      seen.add(key)
    }
  },
  catch: toError,
})

const readIssueBody = (body: Option.Option<string>, bodyFile: Option.Option<string>) => Effect.tryPromise({
  try: async () => {
    if (Option.isSome(body)) {
      if (Option.isSome(bodyFile)) throw new Error("Use either --body or --body-file, not both.")
      return body.value
    }
    return Option.isSome(bodyFile) ? await Bun.file(bodyFile.value).text() : undefined
  },
  catch: toError,
})

const parseIssueRepo = (repo: string, number?: number) => Effect.try({
  try: () => {
    if (number !== undefined && (!Number.isSafeInteger(number) || number <= 0 || number > 2_147_483_647)) {
      throw new Error("Issue number must be a positive 32-bit integer.")
    }
    return parseRepo(repo)
  },
  catch: toError,
})

const runIssueWrite = (
  command: string,
  repo: ReturnType<typeof parseRepo>,
  write: (octokit: GitHubOctokit) => Promise<{ number: number; url: string; github_write?: boolean }>,
) => Effect.gen(function* () {
  const { octokit, token } = yield* createRepoOctokit(repo)
  const result = yield* Effect.tryPromise({
    try: () => write(octokit),
    catch: (error) => {
      const message = errorMessage(error)
      return token.token && message.includes(token.token)
        ? new Error(message.replaceAll(token.token, "[REDACTED]"))
        : toError(error)
    },
  })
  yield* printSuccess(command, {
    repo: repo.fullName,
    dry_run: false,
    github_write: true,
    ...result,
    actor: "shitratgit[bot]",
    installation_id: token.installationId,
  }, [{
    command: "comment <repo> <number> --body-file <path>",
    description: "Post a comment on the issue as ShitRat",
    params: { repo: { value: repo.fullName }, number: { value: result.number }, path: { required: true } },
  }])
})

const printIssueFailure = (command: string, error: unknown, code: string) =>
  printFailure(command, error, code,
    "Check the arguments, repository access, and Issues: write permission. If a write may have landed, check the issue before retrying.")

export const createIssueCmd = Command.make(
  "create-issue",
  {
    repo: repoArg,
    title: issueTitleOption,
    body: bodyOption,
    bodyFile: bodyFileOption,
    assignees: issueAssigneeOption,
    labels: Options.text("label").pipe(Options.repeated, Options.withDescription("Label name; repeat for each label")),
    dryRun: issueDryRunOption,
  },
  ({ repo, title, body, bodyFile, assignees, labels, dryRun }) => {
    const command = `create-issue ${repo}`
    return Effect.gen(function* () {
      const repoRef = yield* parseIssueRepo(repo)
      if (!title.trim()) return yield* Effect.fail(new Error("--title must not be blank."))
      yield* validateIssueAssignees(assignees)
      const bodyText = yield* readIssueBody(body, bodyFile)
      const request = {
        owner: repoRef.owner,
        repo: repoRef.repo,
        title,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        ...(assignees.length ? { assignees } : {}),
        ...(labels.length ? { labels } : {}),
      }
      if (dryRun) return yield* printSuccess(command, { repo: repoRef.fullName, dry_run: true, request, github_write: false })
      yield* runIssueWrite(command, repoRef, (octokit) => createIssue(octokit.rest.issues, request))
    }).pipe(Effect.catchAll((error) => printIssueFailure(command, error, "CREATE_ISSUE_FAILED")))
  },
).pipe(Command.withDescription("Create a GitHub issue as ShitRat"))

export const editIssueCmd = Command.make(
  "edit-issue",
  {
    repo: repoArg,
    number: issueNumberArg,
    title: issueTitleOption.pipe(Options.optional),
    body: bodyOption,
    bodyFile: bodyFileOption,
    assignees: issueAssigneeOption,
    state: Options.choice("state", ["open", "closed"] as const).pipe(Options.optional),
    dryRun: issueDryRunOption,
  },
  ({ repo, number, title, body, bodyFile, assignees, state, dryRun }) => {
    const command = `edit-issue ${repo} ${number}`
    return Effect.gen(function* () {
      const repoRef = yield* parseIssueRepo(repo, number)
      const titleText = optionToUndefined(title)
      if (titleText !== undefined && !titleText.trim()) return yield* Effect.fail(new Error("--title must not be blank."))
      yield* validateIssueAssignees(assignees)
      const bodyText = yield* readIssueBody(body, bodyFile)
      const issueState = optionToUndefined(state)
      const changed = {
        ...(titleText !== undefined ? { title: titleText } : {}),
        ...(bodyText !== undefined ? { body: bodyText } : {}),
        ...(assignees.length ? { assignees } : {}),
        ...(issueState !== undefined ? { state: issueState } : {}),
      }
      if (!Object.keys(changed).length) return yield* Effect.fail(new Error("Provide at least one of --title, --body/--body-file, --assignee, or --state."))
      const request = { owner: repoRef.owner, repo: repoRef.repo, issue_number: number, ...changed }
      if (dryRun) return yield* printSuccess(command, { repo: repoRef.fullName, number, dry_run: true, request, github_write: false })
      yield* runIssueWrite(command, repoRef, (octokit) => editIssue(octokit.rest.issues, request))
    }).pipe(Effect.catchAll((error) => printIssueFailure(command, error, "EDIT_ISSUE_FAILED")))
  },
).pipe(Command.withDescription("Edit a GitHub issue's title, body, assignees, or state as ShitRat"))

export const pinIssueCmd = Command.make(
  "pin-issue",
  {
    repo: repoArg,
    number: issueNumberArg,
    unpin: Options.boolean("unpin").pipe(Options.withDescription("Unpin the issue instead")),
    dryRun: issueDryRunOption,
  },
  ({ repo, number, unpin, dryRun }) => {
    const command = `pin-issue ${repo} ${number}${unpin ? " --unpin" : ""}`
    return Effect.gen(function* () {
      const repoRef = yield* parseIssueRepo(repo, number)
      const ref = { owner: repoRef.owner, repo: repoRef.repo, issue_number: number }
      if (dryRun) return yield* printSuccess(command, {
        repo: repoRef.fullName,
        number,
        dry_run: true,
        request: issuePinRequest(ref, unpin),
        github_write: false,
      })
      yield* runIssueWrite(command, repoRef, (octokit) => setIssuePinned(octokit.graphql, ref, unpin))
    }).pipe(Effect.catchAll((error) => printIssueFailure(command, error, "PIN_ISSUE_FAILED")))
  },
).pipe(Command.withDescription("Pin or unpin a GitHub issue as ShitRat"))

export const commitFileCmd = Command.make(
  "commit-file",
  {
    repo: repoArg,
    branch: branchOption,
    message: messageOption,
    file: fileOption,
    repoPath: repoPathOption,
    createBranchFrom: createBranchFromOption,
    dryRun: dryRunOption,
  },
  ({ repo, branch, message, file, repoPath, createBranchFrom, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const targetBranch = normalizeGitRef(branch)
      const prepared = yield* prepareCommitFile(file, repoPath)
      const command = `commit-file ${repoRef.fullName}`

      if (dryRun) {
        yield* printSuccess(
          command,
          {
            dry_run: true,
            repo: repoRef.fullName,
            branch: targetBranch,
            message,
            file: {
              local_path: prepared.localPath,
              repo_path: prepared.repoPath,
              size: prepared.size,
              sha256: prepared.sha256,
            },
            github_write: false,
          },
          [
            {
              command: "commit-file <repo> --branch <branch> --message <message> --file <file> [--path <path>]",
              description: "Commit this local file to GitHub as ShitRat",
              params: {
                repo: { value: repoRef.fullName, required: true },
                branch: { value: targetBranch, default: "main" },
                message: { value: message, required: true },
                file: { value: prepared.localPath, required: true },
                path: { value: prepared.repoPath },
              },
            },
          ],
        )
        return
      }

      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const branchHead = yield* ensureBranch(octokit, repoRef, targetBranch, createBranchFrom)

      const existingSha = yield* Effect.tryPromise({
        try: async () => {
          try {
            const existing = await octokit.rest.repos.getContent({
              owner: repoRef.owner,
              repo: repoRef.repo,
              path: prepared.repoPath,
              ref: targetBranch,
            })

            if (Array.isArray(existing.data) || existing.data.type !== "file") {
              throw new Error(`Repository path '${prepared.repoPath}' exists but is not a file.`)
            }

            return existing.data.sha
          } catch (error) {
            if (isNotFoundError(error) || isEmptyRepositoryError(error)) return undefined
            throw error
          }
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })

      const fileRequest = {
            owner: repoRef.owner,
            repo: repoRef.repo,
            path: prepared.repoPath,
            message,
            content: prepared.base64,
            branch: targetBranch,
            author: shitRatCommitIdentity(),
            committer: shitRatCommitIdentity(),
            ...(existingSha ? { sha: existingSha } : {}),
          }

      const response = yield* Effect.tryPromise({
        try: () => octokit.rest.repos.createOrUpdateFileContents(fileRequest),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })

      yield* printSuccess(
        command,
        {
          repo: repoRef.fullName,
          branch: targetBranch,
          action: existingSha ? "updated" : "created",
          created_branch: branchHead.createdBranch,
          file: {
            local_path: prepared.localPath,
            repo_path: prepared.repoPath,
            size: prepared.size,
            sha256: prepared.sha256,
            content_url: response.data.content?.html_url,
          },
          commit: {
            sha: response.data.commit.sha,
            html_url: response.data.commit.html_url,
          },
          actor: "shitratgit[bot]",
          installation_id: token.installationId,
        },
        [
          {
            command: "status <repo>",
            description: "Verify ShitRat still has access to this repository",
            params: { repo: { value: repoRef.fullName, required: true } },
          },
          {
            command: "commit-file <repo> --branch <branch> --message <message> --file <file> [--path <path>]",
            description: "Commit another local file to GitHub as ShitRat",
            params: {
              repo: { value: repoRef.fullName, required: true },
              branch: { value: targetBranch, default: "main" },
              message: { required: true },
              file: { required: true },
              path: { description: "Target repository path" },
            },
          },
        ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `commit-file ${repo}`,
          error,
          "COMMIT_FILE_FAILED",
          "Verify Contents: write permission, repo installation access, branch existence, and file/path arguments. Use --dry-run first if unsure.",
          [
            {
              command: "commit-file <repo> --branch <branch> --message <message> --file <file> [--path <path>] [--dry-run]",
              description: "Preview or retry committing a local file as ShitRat",
              params: {
                repo: { value: repo, required: true },
                branch: { default: "main" },
                message: { required: true },
                file: { required: true },
                path: { description: "Target repository path" },
              },
            },
          ],
        ),
      ),
    ),
).pipe(Command.withDescription("Commit one local file to GitHub as ShitRat"))


export const commitFilesCmd = Command.make(
  "commit-files",
  {
    repo: repoArg,
    branch: branchOption,
    message: messageOption,
    files: filesOption,
    createBranchFrom: createBranchFromOption,
    dryRun: dryRunOption,
  },
  ({ repo, branch, message, files, createBranchFrom, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const targetBranch = normalizeGitRef(branch)
      const command = `commit-files ${repoRef.fullName}`

      if (files.length === 0) {
        throw new Error("Pass at least one --file <path>.")
      }

      const preparedFiles = yield* Effect.forEach(files, (file) =>
        prepareCommitFile(file, Option.none()),
      )
      const duplicate = findDuplicateRepoPath(preparedFiles)
      if (duplicate) {
        throw new Error(`Duplicate repository path '${duplicate}'. Each --file must map to one unique path.`)
      }
      const totalBytes = preparedFiles.reduce((sum, prepared) => sum + prepared.size, 0)
      if (totalBytes > MAX_COMMIT_BATCH_BYTES) {
        throw new Error(
          `Commit batch is ${totalBytes} bytes; commit-files is capped at ${MAX_COMMIT_BATCH_BYTES} bytes. Use normal git for larger changes.`,
        )
      }

      const fileReceipts = preparedFiles.map((prepared) => ({
        local_path: prepared.localPath,
        repo_path: prepared.repoPath,
        size: prepared.size,
        sha256: prepared.sha256,
      }))

      if (dryRun) {
        yield* printSuccess(
          command,
          {
            dry_run: true,
            repo: repoRef.fullName,
            branch: targetBranch,
            message,
            files: fileReceipts,
            file_count: preparedFiles.length,
            total_size: totalBytes,
            github_write: false,
          },
          [
            {
              command: "commit-files <repo> --branch <branch> --message <message> --file <file> [--file <file>...]",
              description: "Atomically commit these local files to GitHub as ShitRat",
              params: {
                repo: { value: repoRef.fullName, required: true },
                branch: { value: targetBranch, default: "main" },
                message: { value: message, required: true },
                file: { required: true, description: "Repeat --file for each local file" },
              },
            },
          ],
        )
        return
      }

      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const branchBase = yield* resolveBranchBase(octokit, repoRef, targetBranch, createBranchFrom)

      const commitResult = branchBase.repositoryEmpty
        ? yield* commitFilesToEmptyRepository(
            repoRef,
            targetBranch,
            message,
            preparedFiles,
            token.token,
          ).pipe(
            Effect.map((commit) => ({
              commit,
              createdBranch: true,
              emptyRepository: true,
            })),
          )
        : yield* Effect.tryPromise({
            try: async () => {
              const baseHeadSha = branchBase.headSha
              if (!baseHeadSha) throw new Error("Resolved branch base is missing a commit sha.")

              const baseCommit = await octokit.rest.git.getCommit({
                owner: repoRef.owner,
                repo: repoRef.repo,
                commit_sha: baseHeadSha,
              })

              await Promise.all(
                preparedFiles.map((prepared) =>
                  preflightRepoPath(octokit, repoRef, baseHeadSha, prepared.repoPath),
                ),
              )

              const blobs = await Promise.all(
                preparedFiles.map(async (prepared) => {
                  const blob = await octokit.rest.git.createBlob({
                    owner: repoRef.owner,
                    repo: repoRef.repo,
                    content: prepared.base64,
                    encoding: "base64",
                  })
                  return { prepared, sha: blob.data.sha }
                }),
              )

              const tree = await octokit.rest.git.createTree({
                owner: repoRef.owner,
                repo: repoRef.repo,
                base_tree: baseCommit.data.tree.sha,
                tree: blobs.map(({ prepared, sha }) => ({
                  path: prepared.repoPath,
                  mode: prepared.gitMode,
                  type: "blob" as const,
                  sha,
                })),
              })

              const newCommit = await octokit.rest.git.createCommit({
                owner: repoRef.owner,
                repo: repoRef.repo,
                message,
                tree: tree.data.sha,
                parents: [baseHeadSha],
                author: shitRatCommitIdentity(),
                committer: shitRatCommitIdentity(),
              })

              if (branchBase.branchExists) {
                await octokit.rest.git.updateRef({
                  owner: repoRef.owner,
                  repo: repoRef.repo,
                  ref: `heads/${targetBranch}`,
                  sha: newCommit.data.sha,
                  force: false,
                })
                return {
                  commit: { sha: newCommit.data.sha, html_url: newCommit.data.html_url },
                  createdBranch: false,
                  emptyRepository: false,
                }
              }

              try {
                await octokit.rest.git.createRef({
                  owner: repoRef.owner,
                  repo: repoRef.repo,
                  ref: `refs/heads/${targetBranch}`,
                  sha: newCommit.data.sha,
                })
                return {
                  commit: { sha: newCommit.data.sha, html_url: newCommit.data.html_url },
                  createdBranch: true,
                  emptyRepository: false,
                }
              } catch (createError) {
                if (!isAlreadyExistsError(createError)) throw createError
                await octokit.rest.git.updateRef({
                  owner: repoRef.owner,
                  repo: repoRef.repo,
                  ref: `heads/${targetBranch}`,
                  sha: newCommit.data.sha,
                  force: false,
                })
                return {
                  commit: { sha: newCommit.data.sha, html_url: newCommit.data.html_url },
                  createdBranch: false,
                  emptyRepository: false,
                }
              }
            },
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          })

      yield* printSuccess(
        command,
        {
          repo: repoRef.fullName,
          branch: targetBranch,
          created_branch: commitResult.createdBranch,
          empty_repository: commitResult.emptyRepository,
          files: fileReceipts,
          file_count: preparedFiles.length,
          total_size: totalBytes,
          commit: {
            sha: commitResult.commit.sha,
            html_url: commitResult.commit.html_url,
          },
          actor: "shitratgit[bot]",
          installation_id: token.installationId,
        },
        [
          {
            command: "status <repo>",
            description: "Verify ShitRat still has access to this repository",
            params: { repo: { value: repoRef.fullName, required: true } },
          },
          {
            command: "commit-files <repo> --branch <branch> --message <message> --file <file> [--file <file>...] [--dry-run]",
            description: "Commit another small batch of files atomically as ShitRat",
            params: {
              repo: { value: repoRef.fullName, required: true },
              branch: { value: targetBranch, default: "main" },
              message: { required: true },
              file: { required: true, description: "Repeat --file for each local file" },
            },
          },
        ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `commit-files ${repo}`,
          error,
          "COMMIT_FILES_FAILED",
          "Verify Contents: write permission, repo installation access, branch existence, and that every --file is inside cwd. Use --dry-run first if unsure.",
          [
            {
              command: "commit-files <repo> --branch <branch> --message <message> --file <file> [--file <file>...] [--dry-run]",
              description: "Preview or retry an atomic multi-file commit as ShitRat",
              params: {
                repo: { value: repo, required: true },
                branch: { default: "main" },
                message: { required: true },
                file: { required: true, description: "Repeat --file for each local file" },
              },
            },
          ],
        ),
      ),
    ),
).pipe(Command.withDescription("Atomically commit multiple local files to GitHub as ShitRat"))

export const pushCmd = Command.make(
  "push",
  {
    repo: repoArg,
    branch: pushBranchOption,
    repoDir: repoDirOption,
    allowAnyAuthor: allowAnyAuthorOption,
    allowPublicPath: allowPublicPathOption,
    dryRun: dryRunOption,
  },
  ({ repo, branch, repoDir, allowAnyAuthor, allowPublicPath, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const command = `push ${repoRef.fullName}`
      const repository = yield* Effect.tryPromise({
        try: () =>
          inspectPushRepository({
            repo: repoRef.fullName,
            repoDir,
            ...(Option.isSome(branch) ? { branch: branch.value } : {}),
          }),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      yield* Effect.tryPromise({
        try: () => fetchPushRefs(repository, token.token),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      // Unknown visibility is treated as public: a needless scan costs a moment, a leak is permanent.
      const repoInfo = yield* Effect.tryPromise(() =>
        octokit.rest.repos.get({ owner: repoRef.owner, repo: repoRef.repo }),
      ).pipe(
        Effect.map((r) => ({
          visibility: r.data.visibility ?? (r.data.private ? "private" : "public"),
          defaultBranch: r.data.default_branch as string | undefined,
        })),
        Effect.orElseSucceed(() => ({ visibility: "unknown", defaultBranch: undefined as string | undefined })),
      )
      const plan = yield* Effect.tryPromise({
        try: () => resolvePushPlan(repository, allowAnyAuthor, repoInfo.defaultBranch),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      const statusAction: NextAction = {
        command: "status <repo>",
        description: "Verify ShitRat still has access to this repository",
        params: { repo: { value: repoRef.fullName, required: true } },
      }

      if (plan.nothingToPush) {
        yield* printSuccess(
          command,
          {
            repo: repoRef.fullName,
            branch: repository.branch,
            pushed: 0,
            range: plan.range,
            actor: "shitratgit[bot]",
            note: "Local and origin branch tips already match; nothing to push.",
          },
          [statusAction],
        )
        return
      }

      const visibility = repoInfo.visibility
      const guard = yield* Effect.tryPromise({
        try: async () => {
          if (visibility === "private" || visibility === "internal") return undefined
          const rules = rulesFor(await loadGuardConfig())
          const patches = await readOutgoingPatches(repository, plan)
          const findings = patches.flatMap((p) => [
            ...scanMessage(p.commit, p.message, rules),
            ...scanPatch({ commit: p.commit, patch: p.patch }, rules),
          ])
          const repoAllow = await readRepoAllow(octokit, repoRef, repoInfo.defaultBranch)
          const verdict = judge(findings, [...allowPublicPath, ...repoAllow])
          if (verdict.blocking.length > 0) {
            const shown = verdict.blocking.slice(0, 25).map(describeFinding)
            const more = verdict.blocking.length > shown.length ? [`... and ${verdict.blocking.length - shown.length} more`] : []
            throw new ShitRatPushError(
              `Refusing to push private material to ${visibility} repo ${repoRef.fullName} (${verdict.blocking.length} finding(s)):\n${[...shown, ...more].join("\n")}`,
              "PUBLIC_PUSH_REFUSED",
              refusalFix(verdict, repoRef.fullName),
            )
          }
          const waiverLog =
            verdict.waived.length > 0
              ? await logWaivers({
                  repo: repoRef.fullName,
                  branch: repository.branch,
                  range: plan.range,
                  allow: allowPublicPath,
                  repoAllow,
                  waived: verdict.waived,
                  dryRun,
                })
              : undefined
          return {
            visibility,
            scanned_commits: patches.length,
            waived: verdict.waived.length,
            ...(repoAllow.length > 0 ? { repo_allow: repoAllow } : {}),
            ...(waiverLog ? { waiver_log: waiverLog } : {}),
          }
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })

      yield* Effect.tryPromise({
        try: () => pushWithGit(repository, token.token, dryRun),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      const attest = dryRun ? undefined : yield* Effect.promise(() => attestPushedSha(repoRef.fullName, plan.newSha, { command: "push" }))

      yield* printSuccess(
        command,
        {
          repo: repoRef.fullName,
          branch: repository.branch,
          pushed: dryRun ? 0 : plan.pushedCount,
          ...(dryRun ? { dry_run: true, would_push: plan.pushedCount } : {}),
          range: plan.range,
          actor: "shitratgit[bot]",
          public_push_guard: guard ?? { visibility, scanned: false, note: "private repo: not scanned" },
          ...(dryRun
            ? { note: "git push --dry-run succeeded; no remote ref was changed." }
            : {}),
          ...withAttest(attest),
        },
        [statusAction],
      )
    }).pipe(
      Effect.catchAll((error) => {
        const code = error instanceof ShitRatPushError ? error.code : "PUSH_FAILED"
        const fix =
          error instanceof ShitRatPushError
            ? error.fix
            : "Verify GitHub App access, the local origin, branch protection, and network access, then retry."
        const retryAction: NextAction = {
          command:
            code === "AUTHOR_NOT_BOT"
              ? "push <repo> [--branch <name>] [--repo-dir <path>] --allow-any-author"
              : code === "PUBLIC_PUSH_REFUSED"
                ? "push <repo> [--branch <name>] [--repo-dir <path>] [--allow-public-path <glob>]... --dry-run"
                : "push <repo> [--branch <name>] [--repo-dir <path>] [--dry-run]",
          description:
            code === "AUTHOR_NOT_BOT"
              ? "Retry only if the outgoing non-bot authors are intentional"
              : code === "PUBLIC_PUSH_REFUSED"
                ? "After cleaning the outgoing commits, dry-run again; waive only a known-safe non-secret false positive"
                : "Retry the local branch push",
          params: {
            repo: { value: repo, required: true },
            branch: { description: "Defaults to the checked-out branch" },
            "repo-dir": { value: repoDir, default: process.cwd() },
          },
        }
        return printFailure(`push ${repo}`, error, code, fix, [retryAction])
      }),
    ),
).pipe(Command.withDescription("Push existing local commits with ShitRat GitHub App auth"))

export const mergeCmd = Command.make(
  "merge",
  {
    repo: repoArg,
    base: baseOption,
    head: headOption,
    message: Options.text("message").pipe(
      Options.withDescription("Merge commit message; defaults to GitHub's merge message"),
      Options.optional,
    ),
    dryRun: dryRunOption,
  },
  ({ repo, base, head, message, dryRun }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const baseBranch = normalizeGitRef(base)
      const headRef = normalizeGitRef(head)
      const command = `merge ${repoRef.fullName}`
      const mergeMessage = optionToUndefined(message)

      if (dryRun) {
        yield* printSuccess(
          command,
          {
            dry_run: true,
            repo: repoRef.fullName,
            base: baseBranch,
            head: headRef,
            message: mergeMessage,
            github_write: false,
          },
          [
            {
              command: "merge <repo> --base <base-branch> --head <head-branch> [--message <message>]",
              description: "Merge the head branch into the base branch as ShitRat",
              params: {
                repo: { value: repoRef.fullName, required: true },
                base: { value: baseBranch, default: "main" },
                head: { value: headRef, required: true },
                message: { description: "Merge commit message" },
              },
            },
          ],
        )
        return
      }

      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const response = yield* Effect.tryPromise({
        try: () =>
          octokit.rest.repos.merge({
            owner: repoRef.owner,
            repo: repoRef.repo,
            base: baseBranch,
            head: headRef,
            ...(mergeMessage ? { commit_message: mergeMessage } : {}),
          }),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })

      yield* printSuccess(
        command,
        {
          repo: repoRef.fullName,
          base: baseBranch,
          head: headRef,
          commit: {
            sha: response.data.sha,
            html_url: response.data.html_url,
            message: response.data.commit.message,
          },
          actor: "shitratgit[bot]",
          installation_id: token.installationId,
        },
        [
          {
            command: "status <repo>",
            description: "Verify ShitRat still has access to this repository",
            params: { repo: { value: repoRef.fullName, required: true } },
          },
        ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `merge ${repo}`,
          error,
          "MERGE_FAILED",
          "Verify Contents: write permission, branch names, installation access, and that GitHub can merge the branches cleanly. Use --dry-run first if unsure.",
          [
            {
              command: "merge <repo> --base <base-branch> --head <head-branch> [--message <message>] [--dry-run]",
              description: "Preview or retry merging a branch as ShitRat",
              params: {
                repo: { value: repo, required: true },
                base: { default: "main" },
                head: { required: true },
              },
            },
          ],
        ),
      ),
    ),
).pipe(Command.withDescription("Merge one branch into another as ShitRat"))

export const reviewCmd = Command.make(
  "review",
  {
    repo: repoArg,
    number: issueNumberArg,
    event: eventOption,
    body: bodyOption,
    bodyFile: bodyFileOption,
  },
  ({ repo, number, event, body, bodyFile }) =>
    Effect.gen(function* () {
      const repoRef = parseRepo(repo)
      const bodyText = yield* readBody(`review ${repoRef.fullName} ${number}`, body, bodyFile)
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const review = yield* Effect.tryPromise(() =>
        octokit.rest.pulls.createReview({
          owner: repoRef.owner,
          repo: repoRef.repo,
          pull_number: number,
          event,
          body: bodyText,
        }),
      )

      yield* printSuccess(
        `review ${repoRef.fullName} ${number}`,
        {
          repo: repoRef.fullName,
          number,
          event,
          state: review.data.state,
          url: review.data.html_url,
          author: review.data.user?.login,
          installation_id: token.installationId,
        },
        [
          {
            command: "review <repo> <number> --event <event> --body-file <path>",
            description: "Create another pull request review as ShitRat",
            params: {
              repo: { value: repoRef.fullName, required: true },
              number: { value: number, required: true },
              event: { enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"], value: event },
              path: { required: true, description: "Markdown body file" },
            },
          },
        ],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printFailure(
          `review ${repo} ${number}`,
          error,
          "REVIEW_FAILED",
          "Verify Pull requests: write permission, installation access to the repo, and that the number is a pull request.",
        ),
      ),
    ),
).pipe(Command.withDescription("Create a pull request review as ShitRat"))

export const getCmd = Command.make(
  "get",
  {
    repo: repoArg,
    path: Args.text({ name: "path" }).pipe(Args.withDescription("REST path under /repos/<owner>/<repo>, with an optional query string")),
  },
  ({ repo, path }) =>
    Effect.gen(function* () {
      const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: toError })
      const { octokit } = yield* createRepoOctokit(repoRef)
      const result = yield* Effect.tryPromise({
        try: () => readRepoPath(octokit, { owner: repoRef.owner, repo: repoRef.repo }, path),
        catch: toError,
      })
      yield* printSuccess(`get ${repoRef.fullName} ${path}`, { repo: repoRef.fullName, ...result })
    }).pipe(
      Effect.catchAll((error) =>
        printCiFailure(
          `get ${repo} ${path}`,
          error,
          "GET_FAILED",
          error instanceof CiReadError && error.code === "PERMISSION_DENIED"
            ? "The shitratgit app lacks the permission this path needs; ask the app owner. Do not fall back to a personal token."
            : "Check the path against GitHub's REST docs; get reads only paths under the named repository.",
        ),
      ),
    ),
).pipe(Command.withDescription("Read one GitHub REST path under a repository as ShitRat; GET only"))

export const workflowStateCmd = Command.make(
  "workflow-state",
  {
    repo: repoArg,
    workflow: Args.text({ name: "workflow" }).pipe(Args.withDescription("Workflow file name (e.g. ship.yml) or numeric id")),
    action: Args.choice([["enable", "enable"], ["disable", "disable"]] as const, { name: "action" }).pipe(Args.withDescription("enable or disable")),
    dryRun: Options.boolean("dry-run").pipe(Options.withDescription("Preview only (the default)")),
    yes: Options.boolean("yes").pipe(Options.withDescription("Change the workflow's state")),
  },
  ({ repo, workflow, action, dryRun, yes }) =>
    Effect.gen(function* () {
      if (dryRun && yes) return yield* Effect.fail(new CiReadError("INVALID_INPUT", "Use either --dry-run or --yes, not both."))
      const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: toError })
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const result = yield* Effect.tryPromise({
        try: () => setWorkflowState(octokit, { owner: repoRef.owner, repo: repoRef.repo }, workflow, action, !yes),
        catch: toError,
      })
      const params = { repo: { value: repoRef.fullName, required: true }, workflow: { value: workflow, required: true } }
      yield* printSuccess(
        `workflow-state ${repoRef.fullName} ${workflow} ${action}`,
        { repo: repoRef.fullName, installation_id: token.installationId, ...result, dry_run: !yes, github_write: result.changed },
        "would_set" in result
          ? [{ command: `workflow-state <repo> <workflow> ${action} --yes`, description: `Set ${result.path} to ${result.would_set}`, params }]
          : [],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printCiFailure(
          `workflow-state ${repo} ${workflow} ${action}`,
          error,
          "WORKFLOW_STATE_FAILED",
          error instanceof CiReadError && error.code === "PERMISSION_DENIED"
            ? "Grant the shitratgit GitHub App Actions: write. Do not fall back to a personal token."
            : "Verify the workflow file exists and read its state again before retrying.",
        ),
      ),
    ),
).pipe(Command.withDescription("Enable or disable a GitHub Actions workflow as ShitRat; preview by default, --yes to change"))

const previewOrYes = (dryRun: boolean, yes: boolean) =>
  dryRun && yes ? Effect.fail(new CiReadError("INVALID_INPUT", "Use either --dry-run or --yes, not both.")) : Effect.void

const lockRefFix = (error: unknown, otherwise: string) =>
  error instanceof CiReadError && error.code === "PERMISSION_DENIED"
    ? "Grant the shitratgit GitHub App Contents: write, and check no ruleset restricts this ref namespace. Do not fall back to a personal token."
    : error instanceof CiReadError && error.code === "CONFLICT"
      ? "Another writer moved the ref first. Read it again with get, then decide from what it holds now; never force it."
      : error instanceof CiReadError && error.code === "REF_UNCONFIRMED"
        ? "Do not assume either outcome. Read the ref with get: if it holds your sha you hold it; otherwise decide from what it holds."
        : otherwise

export const gitCommitCmd = Command.make(
  "git-commit",
  {
    repo: repoArg,
    tree: Options.text("tree").pipe(Options.withDescription("Full sha of a tree already in the repository")),
    parent: Options.text("parent").pipe(Options.optional, Options.withDescription("Full sha of the one parent commit; omit for a root commit")),
    message: Options.text("message").pipe(
      Options.withDescription("Commit message, at most 4096 characters; shitrat appends a random Lock-Nonce trailer so every call yields a unique sha"),
    ),
    dryRun: Options.boolean("dry-run").pipe(Options.withDescription("Preview only (the default)")),
    yes: Options.boolean("yes").pipe(Options.withDescription("Create the commit object")),
  },
  ({ repo, tree, parent, message, dryRun, yes }) =>
    Effect.gen(function* () {
      yield* previewOrYes(dryRun, yes)
      const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: toError })
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const result = yield* Effect.tryPromise({
        try: () =>
          createCommitObject(octokit, { owner: repoRef.owner, repo: repoRef.repo }, { tree, parent: optionToUndefined(parent), message }, !yes),
        catch: toError,
      })
      const params = { repo: { value: repoRef.fullName, required: true } }
      yield* printSuccess(
        `git-commit ${repoRef.fullName}`,
        { repo: repoRef.fullName, installation_id: token.installationId, ...result, dry_run: !yes, github_write: result.changed },
        result.changed ? [] : [{ command: "git-commit <repo> --tree <sha> [--parent <sha>] --message <text> --yes", description: "Create this commit object", params }],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printCiFailure(`git-commit ${repo}`, error, "GIT_COMMIT_FAILED", lockRefFix(error, "Check that the tree and parent shas exist in the repository.")),
      ),
    ),
).pipe(Command.withDescription("Create one commit object as ShitRat without moving any ref; preview by default, --yes to create"))

const lockRefArg = Args.text({ name: "ref" }).pipe(Args.withDescription("Lock ref, refs/<namespace>/<name>, never under heads, tags or pull"))

export const refCreateCmd = Command.make(
  "ref-create",
  {
    repo: repoArg,
    ref: lockRefArg,
    sha: Options.text("sha").pipe(Options.withDescription("Full sha the new ref points at")),
    dryRun: Options.boolean("dry-run").pipe(Options.withDescription("Preview only (the default)")),
    yes: Options.boolean("yes").pipe(Options.withDescription("Create the ref")),
  },
  ({ repo, ref, sha, dryRun, yes }) =>
    Effect.gen(function* () {
      yield* previewOrYes(dryRun, yes)
      const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: toError })
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const result = yield* Effect.tryPromise({
        try: () => createLockRef(octokit, { owner: repoRef.owner, repo: repoRef.repo }, ref, sha, !yes),
        catch: toError,
      })
      const params = { repo: { value: repoRef.fullName, required: true }, ref: { value: ref, required: true } }
      yield* printSuccess(
        `ref-create ${repoRef.fullName} ${ref}`,
        { repo: repoRef.fullName, installation_id: token.installationId, ...result, dry_run: !yes, github_write: result.changed },
        "would_create" in result && result.would_create !== null
          ? [{ command: "ref-create <repo> <ref> --sha <sha> --yes", description: `Create ${ref}`, params }]
          : [],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printCiFailure(`ref-create ${repo} ${ref}`, error, "REF_CREATE_FAILED", lockRefFix(error, "Check the sha exists in the repository.")),
      ),
    ),
).pipe(Command.withDescription("Create a lock ref only if it does not exist (CONFLICT if it does); preview by default, --yes to create"))

export const refAdvanceCmd = Command.make(
  "ref-advance",
  {
    repo: repoArg,
    ref: lockRefArg,
    sha: Options.text("sha").pipe(Options.withDescription("Full sha of a commit that descends from where the ref points now")),
    dryRun: Options.boolean("dry-run").pipe(Options.withDescription("Preview only (the default)")),
    yes: Options.boolean("yes").pipe(Options.withDescription("Move the ref forward")),
  },
  ({ repo, ref, sha, dryRun, yes }) =>
    Effect.gen(function* () {
      yield* previewOrYes(dryRun, yes)
      const repoRef = yield* Effect.try({ try: () => parseRepo(repo), catch: toError })
      const { octokit, token } = yield* createRepoOctokit(repoRef)
      const result = yield* Effect.tryPromise({
        try: () => advanceLockRef(octokit, { owner: repoRef.owner, repo: repoRef.repo }, ref, sha, !yes),
        catch: toError,
      })
      const params = { repo: { value: repoRef.fullName, required: true }, ref: { value: ref, required: true } }
      yield* printSuccess(
        `ref-advance ${repoRef.fullName} ${ref}`,
        { repo: repoRef.fullName, installation_id: token.installationId, ...result, dry_run: !yes, github_write: result.changed },
        "would_advance_to" in result ? [{ command: "ref-advance <repo> <ref> --sha <sha> --yes", description: `Move ${ref} forward`, params }] : [],
      )
    }).pipe(
      Effect.catchAll((error) =>
        printCiFailure(`ref-advance ${repo} ${ref}`, error, "REF_ADVANCE_FAILED", lockRefFix(error, "Read the ref again before retrying.")),
      ),
    ),
).pipe(Command.withDescription("Fast-forward a lock ref, never by force (CONFLICT if it moved); preview by default, --yes to move"))
