import { describe, expect, test } from "bun:test"
import { createIssue, editIssue, setIssuePinned } from "../src/github-issues.js"

const repo = { owner: "o", repo: "r" }
const ref = { ...repo, issue_number: 4 }
const url = "https://github.com/o/r/issues/4"

describe("GitHub issue helpers", () => {
  test("create does not read an issue without a usable create receipt", async () => {
    const calls: unknown[] = []
    const issues = {
      create: async (request: unknown) => {
        calls.push(request)
        return { data: { number: 0, html_url: url } }
      },
      get: async (request: unknown) => { calls.push(request) },
    }
    const request = { ...repo, title: "New issue" }
    await expect(createIssue(issues as never, request)).rejects.toThrow("Look for the issue before retrying")
    expect(calls).toEqual([request])
  })

  test("edit does not attempt a read-back if the update itself failed", async () => {
    const calls: unknown[] = []
    const issues = {
      get: async (request: unknown) => {
        calls.push(request)
        return { data: { number: 4, html_url: url } }
      },
      update: async (request: unknown) => {
        calls.push(request)
        throw new Error("Update refused")
      },
    }
    const request = { ...ref, state: "closed" } as const
    await expect(editIssue(issues as never, request)).rejects.toThrow("Update refused")
    expect(calls).toEqual([ref, request])
  })

  test("pin does not mutate when the issue node is absent", async () => {
    const calls: unknown[] = []
    const graphql = async (query: string, variables: Record<string, unknown>) => {
      calls.push({ query, variables })
      return { repository: { issue: null } }
    }
    await expect(setIssuePinned(graphql as never, ref, false)).rejects.toThrow("Issue o/r#4 was not found")
    expect(calls).toEqual([{ query: expect.stringContaining("issue(number: $number)"), variables: { ...repo, number: 4 } }])
  })
})
