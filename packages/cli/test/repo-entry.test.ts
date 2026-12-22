import { describe, expect, test } from "bun:test"
import { readRepoEntry } from "../src/commands/github.js"

type TreeItem = { readonly path: string; readonly type: string; readonly mode: string; readonly sha: string }

const repoRef = { owner: "example", repo: "project", fullName: "example/project" }

const fakeOctokit = (trees: Record<string, ReadonlyArray<TreeItem>>, calls: Array<string>, truncated = false) =>
  ({
    rest: {
      git: {
        getTree: async ({ tree_sha }: { readonly tree_sha: string }) => {
          calls.push(tree_sha)
          const tree = trees[tree_sha]
          if (!tree) throw Object.assign(new Error("Not Found"), { status: 404 })
          return { data: { sha: "tree", truncated, tree } }
        },
      },
      repos: {
        getContent: async () => {
          throw new Error("contents bodies must not be read")
        },
      },
    },
  }) as unknown as Parameters<typeof readRepoEntry>[0]

const notes: ReadonlyArray<TreeItem> = [
  { path: "plan.svx", type: "blob", mode: "100644", sha: "blob-plan" },
  { path: "link", type: "blob", mode: "120000", sha: "blob-link" },
  { path: "sub", type: "tree", mode: "040000", sha: "tree-sub" },
  { path: "vendor", type: "commit", mode: "160000", sha: "commit-vendor" },
]

describe("readRepoEntry", () => {
  test("reads type and blob sha from the parent tree at ref:dir", async () => {
    const calls: Array<string> = []
    const octokit = fakeOctokit({ "abc123:.brain/notes": notes }, calls)
    expect(await readRepoEntry(octokit, repoRef as never, "abc123", ".brain/notes/plan.svx")).toEqual({ type: "file", sha: "blob-plan" })
    expect(await readRepoEntry(octokit, repoRef as never, "abc123", ".brain/notes/link")).toEqual({ type: "symlink", sha: "blob-link" })
    expect(await readRepoEntry(octokit, repoRef as never, "abc123", ".brain/notes/sub")).toEqual({ type: "dir", sha: "tree-sub" })
    expect(await readRepoEntry(octokit, repoRef as never, "abc123", ".brain/notes/vendor")).toEqual({ type: "submodule", sha: "commit-vendor" })
    expect(calls.every((call) => call === "abc123:.brain/notes")).toBe(true)
  })

  test("a top-level path reads the root tree by ref alone", async () => {
    const calls: Array<string> = []
    const octokit = fakeOctokit({ main: [{ path: "README.md", type: "blob", mode: "100644", sha: "blob-readme" }] }, calls)
    expect(await readRepoEntry(octokit, repoRef as never, "main", "README.md")).toEqual({ type: "file", sha: "blob-readme" })
    expect(calls).toEqual(["main"])
  })

  test("a truncated tree proves presence but never absence", async () => {
    const octokit = fakeOctokit({ "abc123:.brain/notes": notes }, [], true)
    expect(await readRepoEntry(octokit, repoRef as never, "abc123", ".brain/notes/plan.svx")).toEqual({ type: "file", sha: "blob-plan" })
    await expect(readRepoEntry(octokit, repoRef as never, "abc123", ".brain/notes/new.svx")).rejects.toThrow("cannot be proven absent")
  })

  test("a name missing from its tree, or a missing parent, is absent", async () => {
    const octokit = fakeOctokit({ "abc123:.brain/notes": notes }, [])
    expect(await readRepoEntry(octokit, repoRef as never, "abc123", ".brain/notes/new.svx")).toBeUndefined()
    expect(await readRepoEntry(octokit, repoRef as never, "abc123", "no/such/dir/file.md")).toBeUndefined()
  })
})
