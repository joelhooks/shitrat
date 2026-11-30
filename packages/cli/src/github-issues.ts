import type { GitHubOctokit } from "./github-app.js"
import type { GraphqlClient } from "./merge-queue.js"

type Issues = GitHubOctokit["rest"]["issues"]
type IssueRef = Pick<NonNullable<Parameters<Issues["get"]>[0]>, "owner" | "repo" | "issue_number">
type Issue = Awaited<ReturnType<Issues["get"]>>["data"]
type CreateIssue = Pick<NonNullable<Parameters<Issues["create"]>[0]>, "owner" | "repo" | "title" | "body" | "assignees" | "labels">
type EditIssue = IssueRef & Pick<NonNullable<Parameters<Issues["update"]>[0]>, "title" | "body" | "assignees" | "state">

const readIssue = async (issues: Pick<Issues, "get">, ref: IssueRef) => {
  const { data } = await issues.get(ref)
  if (data.pull_request) throw new Error(`#${ref.issue_number} is a pull request. Use edit-pr instead.`)
  if (data.number !== ref.issue_number || !data.html_url) throw new Error("GitHub did not return the requested issue.")
  return data
}

const summarize = (issue: Issue) => ({
  number: issue.number,
  url: issue.html_url,
  title: issue.title,
  body: issue.body,
  state: issue.state,
  assignees: issue.assignees?.map(({ login }) => login) ?? [],
  labels: issue.labels.map((label) => typeof label === "string" ? label : label.name),
})

const verifyIssue = async (issues: Pick<Issues, "get">, ref: IssueRef, url: string) => {
  try {
    return summarize(await readIssue(issues, ref))
  } catch (cause) {
    throw new Error(`GitHub accepted the write to issue #${ref.issue_number} (${url}), but read-back failed. Check the issue before retrying.`, { cause })
  }
}

export const createIssue = async (issues: Pick<Issues, "create" | "get">, request: CreateIssue) => {
  const { data } = await issues.create(request)
  if (!Number.isSafeInteger(data.number) || data.number <= 0 || !data.html_url) {
    throw new Error("GitHub accepted the create request but returned no issue receipt. Look for the issue before retrying.")
  }
  return verifyIssue(issues, { owner: request.owner, repo: request.repo, issue_number: data.number }, data.html_url)
}

export const editIssue = async (issues: Pick<Issues, "get" | "update">, request: EditIssue) => {
  const { owner, repo, issue_number } = request
  const ref = { owner, repo, issue_number }
  // The REST Issues endpoints also return and update pull requests.
  const before = await readIssue(issues, ref)
  await issues.update(request)
  return verifyIssue(issues, ref, before.html_url)
}

const ISSUE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) { id url isPinned }
  }
}`

export const issuePinRequest = ({ owner, repo, issue_number }: IssueRef, unpin: boolean) => {
  const operation = unpin ? "unpinIssue" : "pinIssue"
  return {
    lookup: { query: ISSUE_QUERY, variables: { owner, repo, number: issue_number } },
    mutation: {
      operation,
      query: `mutation($id: ID!) { ${operation}(input: { issueId: $id }) { issue { id } } }`,
    },
  }
}

export const setIssuePinned = async (graphql: GraphqlClient, ref: IssueRef, unpin: boolean) => {
  const { lookup, mutation } = issuePinRequest(ref, unpin)
  const read = async () => {
    const data = await graphql<{
      repository: { issue: { id: string; url: string; isPinned: boolean | null } | null } | null
    }>(lookup.query, lookup.variables)
    const issue = data.repository?.issue
    if (!issue?.id || !issue.url) throw new Error(`Issue ${ref.owner}/${ref.repo}#${ref.issue_number} was not found.`)
    return issue
  }
  const before = await read()
  const isPinned = !unpin
  if (before.isPinned === isPinned) return { number: ref.issue_number, url: before.url, isPinned, github_write: false }

  await graphql(mutation.query, { id: before.id })
  try {
    const after = await read()
    if (after.id !== before.id || after.isPinned !== isPinned) throw new Error("GitHub did not return the requested pin state.")
    return { number: ref.issue_number, url: after.url, isPinned: after.isPinned, github_write: true }
  } catch (cause) {
    throw new Error(`GitHub accepted ${mutation.operation} for #${ref.issue_number} (${before.url}), but read-back did not confirm it. Check the issue before retrying.`, { cause })
  }
}
