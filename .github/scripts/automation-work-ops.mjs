import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { readIssueHold } from "./automation-issue-hold.mjs";
import {
  isTrustedAuthor,
  selectWorkContextComments,
} from "./automation-work-comments.mjs";
import {
  fetchCandidateQueue,
  getCandidateSkipReason,
  listAllOpenPullRequests,
  parseLatestFailureMarker,
  resolveActiveRunIssueNumber,
  WORK_EXPLICIT_ISSUE_QUERY,
  WORK_READY_ISSUES_QUERY,
  withBoundedRetry,
} from "./automation-work-queue.mjs";

export {
  fetchCandidateQueue,
  getCandidateSkipReason,
  listAllOpenPullRequests,
  parseLatestFailureMarker,
  resolveActiveRunIssueNumber,
  WORK_EXPLICIT_ISSUE_QUERY,
  WORK_READY_ISSUES_QUERY,
  withBoundedRetry,
};

export const WORK_ISSUE_COMMENTS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $repo) { issue(number: $number) { comments(last: 100, before: $cursor) { pageInfo { hasPreviousPage startCursor } nodes { databaseId author { __typename login } authorAssociation editor { __typename login } lastEditedAt createdAt body } } } } }";

const MAX_ISSUE_COMMENT_PAGES = 10;

export async function fetchOrgPrTemplate({
  github,
  context,
  core,
  env = process.env,
}) {
  let orgTemplate = null;
  for (const orgPath of [
    ".github/PULL_REQUEST_TEMPLATE.md",
    "PULL_REQUEST_TEMPLATE.md",
  ]) {
    try {
      const res = await github.rest.repos.getContent({
        owner: context.repo.owner,
        repo: ".github",
        path: orgPath,
      });
      if (
        res?.data &&
        !Array.isArray(res.data) &&
        typeof res.data.content === "string"
      ) {
        orgTemplate = Buffer.from(res.data.content, "base64").toString("utf8");
        break;
      }
    } catch (error) {
      if (error?.status !== 404) {
        core.info(
          `Org PR template lookup (${orgPath}) skipped: ${error?.message || error}`,
        );
      }
    }
  }
  fs.writeFileSync(
    env.TEMPLATE_PAYLOAD,
    JSON.stringify({ orgTemplate }),
    "utf8",
  );
}

export async function fetchIssueComments(github, repo, issueNumber) {
  if (typeof github?.graphql === "function") {
    const pages = [];
    let cursor = null;
    for (let page = 0; page < MAX_ISSUE_COMMENT_PAGES; page += 1) {
      const data = await withBoundedRetry(() =>
        github.graphql(WORK_ISSUE_COMMENTS_QUERY, {
          owner: repo.owner,
          repo: repo.repo,
          number: issueNumber,
          cursor,
        }),
      );
      const conn = data?.repository?.issue?.comments;
      pages.push(conn?.nodes || []);
      if (!conn?.pageInfo?.hasPreviousPage || !conn?.pageInfo?.startCursor) {
        break;
      }
      cursor = conn.pageInfo.startCursor;
    }
    const ordered = [];
    for (let idx = pages.length - 1; idx >= 0; idx -= 1) {
      ordered.push(...pages[idx]);
    }
    return ordered;
  }
  if (typeof github?.rest?.issues?.listComments !== "function") {
    return [];
  }
  if (typeof github.paginate === "function") {
    return (
      (await withBoundedRetry(() =>
        github.paginate(github.rest.issues.listComments, {
          ...repo,
          issue_number: issueNumber,
          per_page: 100,
        }),
      )) || []
    );
  }
  const res = await withBoundedRetry(() =>
    github.rest.issues.listComments({
      ...repo,
      issue_number: issueNumber,
      per_page: 100,
    }),
  );
  return Array.isArray(res) ? res : res?.data || [];
}

export async function stageWorkContext({
  github,
  context,
  core,
  env = process.env,
}) {
  const issueNumber = Number(env.SELECTED_ISSUE);
  const [issueRes, rawComments, corePkg] = await Promise.all([
    withBoundedRetry(() =>
      github.rest.issues.get({ ...context.repo, issue_number: issueNumber }),
    ),
    fetchIssueComments(github, context.repo, issueNumber),
    import("#automation-core"),
  ]);
  const issue = issueRes.data;
  const { reason, current } =
    env.IS_MANUAL_DISPATCH === "true"
      ? { reason: "" }
      : await withBoundedRetry(() =>
          readIssueHold({
            github,
            repo: context.repo,
            number: issueNumber,
            author: issue.user,
            association: issue.author_association,
          }),
        );
  if (reason) {
    throw new Error(`Issue #${issueNumber} is held for a person: ${reason}.`);
  }
  const { title, body } = current ?? issue;
  const isOutsider = !isTrustedAuthor(issue.user, issue.author_association);
  const selectedComments = selectWorkContextComments(rawComments, corePkg);
  let requiredSections = ["Summary", "Fix", "Verification", "Related"];
  try {
    const parsed = JSON.parse(env.REQUIRED_SECTIONS || "[]");
    if (Array.isArray(parsed) && parsed.length > 0) requiredSections = parsed;
  } catch {}
  const payload = {
    kind: "work-implementation",
    issue_number: issueNumber,
    slot_id: env.SLOT_ID,
    pre_push_simplify: env.PRE_PUSH_SIMPLIFY === "true",
    existing_fix_pivot: env.EXISTING_FIX_PIVOT === "true",
    existing_fix_mode: env.EXISTING_FIX_MODE || "author-fix",
    existing_fix_evidence: (env.EXISTING_FIX_EVIDENCE || "")
      .split(",")
      .filter(Boolean),
    title: isOutsider
      ? corePkg.stripBiDiControlChars(title || "")
      : title || "",
    body: isOutsider ? corePkg.replaceHiddenText(body || "") : body || "",
    labels: (issue.labels || [])
      .map((l) => (typeof l === "string" ? l : l.name || ""))
      .filter(Boolean),
    comments: selectedComments.comments,
    comments_omitted: selectedComments.omittedCount,
    pr_template: env.PR_TEMPLATE || "",
    required_sections: requiredSections,
  };
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, "context.json"),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
  core.setOutput(
    "artifact-name",
    `automation-work-context-${issueNumber}-${env.RUN_ATTEMPT}`,
  );
}
