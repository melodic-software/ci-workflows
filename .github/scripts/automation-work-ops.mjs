import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { readIssueHold } from "./automation-issue-hold.mjs";
import {
  readIssueText,
  selectWorkContextComments,
} from "./automation-work-comments.mjs";
import {
  fetchCandidateQueue,
  fetchIssueComments,
  getCandidateSkipReason,
  listAllOpenPullRequests,
  parseLatestFailureMarker,
  resolveActiveRunIssueNumber,
  WORK_EXPLICIT_ISSUE_QUERY,
  WORK_ISSUE_COMMENTS_QUERY,
  WORK_READY_ISSUES_QUERY,
  withBoundedRetry,
} from "./automation-work-queue.mjs";

export {
  fetchCandidateQueue,
  fetchIssueComments,
  getCandidateSkipReason,
  listAllOpenPullRequests,
  parseLatestFailureMarker,
  resolveActiveRunIssueNumber,
  WORK_EXPLICIT_ISSUE_QUERY,
  WORK_ISSUE_COMMENTS_QUERY,
  WORK_READY_ISSUES_QUERY,
  withBoundedRetry,
};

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

export async function stageWorkContext({
  github,
  context,
  core,
  env = process.env,
}) {
  const issueNumber = Number(env.SELECTED_ISSUE);
  const [issueRes, rawComments, corePkg] = await Promise.all([
    withBoundedRetry(() =>
      github.rest.issues.get({
        ...context.repo,
        issue_number: issueNumber,
        mediaType: { format: "full" },
      }),
    ),
    fetchIssueComments(github, context.repo, issueNumber),
    import("#automation-core"),
  ]);
  const issue = issueRes.data;
  const trustedList = readTrustedList(env, (message) => core.warning(message));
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
            trustedList,
          }),
        );
  if (reason) {
    throw new Error(`Issue #${issueNumber} is held for a person: ${reason}.`);
  }
  const { title, body } = readIssueText(
    corePkg,
    issue,
    core,
    trustedList,
    current,
  );
  const selectedComments = selectWorkContextComments(
    rawComments,
    corePkg,
    trustedList,
  );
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
    title,
    body,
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
