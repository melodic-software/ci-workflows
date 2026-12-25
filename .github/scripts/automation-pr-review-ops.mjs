import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  BOT_ACTORS,
  DEPENDABOT_USER_ID,
  findLatestTrustedStickyComment,
  isTrustedAutomationBotComment,
  listIssueComments,
  upsertIssueComment,
} from "#automation-core/code-hosting";
import { listStickyMarkers, renderStageStepSummary } from "#automation-core/presentation";

import {
  isTrustedAccount,
  readTrustedList,
} from "../actions/check-trusted-trigger/trusted-actors.mjs";

const PR_REVIEW_THREADS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id isResolved isOutdated path comments(first: 1) { nodes { body author { __typename login } } } } } } } }";

const OPEN_PRS_OVERLAP_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { pullRequests(states: OPEN, first: 30, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number title headRefName isDraft files(first: 100) { nodes { path } } } } } }";

const RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread { id isResolved }
    }
  }
`;

const MAX_REVIEW_THREAD_PAGES = 20;
const MAX_OPEN_PR_PAGES = 4;
const MAX_CLOSING_ISSUES = 10;
const CLOSING_ISSUES_QUERY = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){closingIssuesReferences(first:${MAX_CLOSING_ISSUES}){totalCount nodes{number state body authorAssociation author{__typename login ... on User{databaseId}} editor{__typename login} lastEditedAt userContentEdits(first:20){totalCount nodes{editor{__typename login}}} repository{nameWithOwner}}}}}}`;
const NON_CLOSING_MARKDOWN =
  /<!--[\s\S]*?(?:-->|(?![\s\S]))|(?<![^\n]) {0,3}(`{3,}(?=[^`\n]*\n)|~{3,}(?!~))[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\2(?!`)/gmu;
const CLOSING_REFERENCE =
  /(?<!\w)(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \t]{0,20}:?[ \t]{0,20}(?:([\w.-]{1,100}\/[\w.-]{1,100})?#|https:\/\/github\.com\/([\w.-]{1,100}\/[\w.-]{1,100})\/issues\/)(\d{1,10})(?!\w)/giu;
const TRUSTED_VERDICT_MARKERS = ["<!-- automation-review-pull-request -->"];
const NEEDS_HUMAN_LABEL = "needs-human";
const NEEDS_SESSION_LABEL = "needs-session";
const UNBLOCK_NEEDS_SESSION_STATUSES = new Set(["needs-session", "escalate-max-rounds"]);
const ISSUE_EVENTS_PER_PAGE = 100;
const MAX_ISSUE_EVENT_PAGES = 10;
const LABEL_EVENT_GRACE_MS = 120_000;
const SHA_HEX_RE = /^[0-9a-f]{7,40}$/u;
const SHA_TOKEN_RE = /(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/giu;
const MERGE_QUEUE_ESCALATION_MARKER_RE =
  /<!--\s*merge-queue-escalation(?:\s*-->|\s+[^\s>\r\n][^>\r\n]*?-->)/iu;
const MERGE_QUEUE_FINGERPRINT_RE =
  /<!--\s*merge-queue-escalation-fingerprint[ \t]+([^\s>\r\n][^>\r\n]*?)-->/giu;

function checkSameRepoOrigin(pr, repoFull, env, context) {
  const apiSameRepo = Boolean(
    pr.head?.repo?.full_name === repoFull &&
      pr.base?.repo?.full_name === repoFull &&
      String(pr.head?.repo?.id ?? "") === String(env.GITHUB_REPOSITORY_ID ?? "") &&
      pr.head?.repo?.id === pr.base?.repo?.id,
  );
  const eventHead = context.payload?.pull_request?.head?.repo;
  const eventSameRepo =
    !context.payload?.pull_request ||
    (eventHead?.full_name === repoFull &&
      String(eventHead?.id ?? "") === String(env.GITHUB_REPOSITORY_ID ?? ""));
  return apiSameRepo && eventSameRepo;
}

async function fetchPaginatedReviewThreads(github, repo, pullNumber) {
  const rawThreads = [];
  let cursor = null;
  for (let page = 0; page < MAX_REVIEW_THREAD_PAGES; page += 1) {
    const gql = await github.graphql(PR_REVIEW_THREADS_QUERY, {
      owner: repo.owner,
      repo: repo.repo,
      number: pullNumber,
      cursor,
    });
    const conn = gql?.repository?.pullRequest?.reviewThreads;
    rawThreads.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return rawThreads.map((t) => {
    const first = t.comments?.nodes?.[0] || {};
    return {
      id: String(t.id),
      authorLogin: first.author?.login || "",
      authorType: first.author?.__typename || "User",
      body: first.body || "",
      path: t.path || "",
      isOutdated: Boolean(t.isOutdated),
      resolved: Boolean(t.isResolved),
    };
  });
}

function actorKey(actor) {
  const login = String(actor?.login || "").toLowerCase();
  const type = String(actor?.__typename || "");
  return login === "" || type === "" ? "" : `${type}:${login}`;
}

function isTrustedIssueBody(issue, people) {
  const author = actorKey(issue?.author);
  if (
    author === "" ||
    !isTrustedAccount({ id: issue.author.databaseId, association: issue.authorAssociation }, people)
  ) {
    return false;
  }
  const byAuthor = (actor) => actorKey(actor) === author;
  const edited = issue?.editor != null || Boolean(issue?.lastEditedAt);
  const edits = issue?.userContentEdits;
  const nodes = Array.isArray(edits?.nodes) ? edits.nodes : [];
  const historyComplete =
    edits == null
      ? !edited
      : nodes.length === edits.totalCount && (!edited || edits.totalCount > 0);
  const historyByAuthor = nodes.every((edit) => byAuthor(edit?.editor));
  const lastEditByAuthor = !edited || byAuthor(issue?.editor);
  return historyComplete && historyByAuthor && lastEditByAuthor;
}

function closingKeywordIssues(body, repoFull) {
  const numbers = new Set();
  const prose = String(body || "").replace(NON_CLOSING_MARKDOWN, " ");
  for (const [, named, linked, number] of prose.matchAll(CLOSING_REFERENCE)) {
    if ((named || linked || repoFull).toLowerCase() === repoFull) {
      numbers.add(Number(number));
    }
  }
  return [...numbers].slice(0, MAX_CLOSING_ISSUES);
}

async function fetchSameRepoClosingIssues(github, repo, { pullNumber, pullBody }, core, env) {
  const repoFull = `${repo.owner}/${repo.repo}`.toLowerCase();
  try {
    const gql = await github.graphql(CLOSING_ISSUES_QUERY, {
      owner: repo.owner,
      repo: repo.repo,
      number: pullNumber,
    });
    const references = gql?.repository?.pullRequest?.closingIssuesReferences;
    if (Number(references?.totalCount ?? 0) > MAX_CLOSING_ISSUES) {
      core.info(
        `#${pullNumber} closes ${references.totalCount} issues; spec-verify reads the first ${MAX_CLOSING_ISSUES}`,
      );
    }
    const sameRepoNodes = (references?.nodes || []).filter(
      (n) => String(n?.repository?.nameWithOwner || "").toLowerCase() === repoFull,
    );
    const named = sameRepoNodes.length === 0 ? closingKeywordIssues(pullBody, repoFull) : [];
    if (named.length > 0) {
      core.warning(
        `The body of #${pullNumber} closes ${named.map((n) => `#${n}`).join(", ")}, but GitHub listed no linked issue in this repository; the token may not be able to read issues, or the number may not be an issue. spec-verify falls back to the pull request body's acceptance criteria`,
      );
    }
    const openNodes = sameRepoNodes.filter((n) => String(n?.state || "").toUpperCase() === "OPEN");
    if (openNodes.length < sameRepoNodes.length) {
      core.info(
        `Ignored ${sameRepoNodes.length - openNodes.length} closed closing issue(s) for #${pullNumber}`,
      );
    }
    const { humans } = readTrustedList(env, (message) => core.warning(message));
    const trusted = openNodes.filter((n) => isTrustedIssueBody(n, humans));
    if (trusted.length < openNodes.length) {
      core.info(
        `Ignored ${openNodes.length - trusted.length} closing issue(s) for #${pullNumber} whose author is neither an organization member nor a listed person, or whose edit history is incomplete or includes another account`,
      );
    }
    return {
      linkedIssues: trusted.map((n) => ({
        number: n.number,
        body: n.body || "",
      })),
    };
  } catch (err) {
    core.warning(
      `Could not read closing issues for #${pullNumber}: ${err.message}; spec-verify falls back to the pull request body's acceptance criteria`,
    );
    return { linkedIssues: [] };
  }
}

async function fetchOpenPullRequestFiles(github, repo, currentPrNumber) {
  const openPrs = [];
  let cursor = null;
  for (let page = 0; page < MAX_OPEN_PR_PAGES; page += 1) {
    const gql = await github.graphql(OPEN_PRS_OVERLAP_QUERY, {
      owner: repo.owner,
      repo: repo.repo,
      cursor,
    });
    const conn = gql?.repository?.pullRequests;
    for (const node of conn?.nodes || []) {
      if (!node || node.number === currentPrNumber) continue;
      openPrs.push({
        prNumber: node.number,
        title: node.title || "",
        headBranch: node.headRefName || "",
        isDraft: Boolean(node.isDraft),
        changedFiles: (node.files?.nodes || []).map((f) => String(f?.path || "")).filter(Boolean),
      });
    }
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return openPrs;
}

function checkedBaseRef(context, env) {
  const eventPr = context.payload?.pull_request;
  return eventPr ? (eventPr.base?.ref ?? "") : env.REVIEWED_BASE_REF || "";
}

function baseChange(pr, checkedBase, prNumber) {
  if (checkedBase === pr.base?.ref) return "";
  return `The base branch of #${prNumber} changed from '${checkedBase}' to '${pr.base?.ref ?? ""}' after this run read it. A rerun of this run stops again; a new run for the current base branch reviews it.`;
}

function hasDependabotLogin(actor) {
  return String(actor?.login || "").toLowerCase() === BOT_ACTORS.DEPENDABOT.login.toLowerCase();
}

function isVerifiedDependabot(actor) {
  return Number(actor?.id) === DEPENDABOT_USER_ID && hasDependabotLogin(actor);
}

function isTrustedDependabotActor(actor) {
  if (!actor || typeof actor !== "object") return false;
  if (!hasDependabotLogin(actor)) return false;
  if (actor.id !== undefined && actor.id !== null) {
    return Number(actor.id) === DEPENDABOT_USER_ID;
  }
  return true;
}

function assertTrustedPullRequestTarget(pr, context, env, sameRepo) {
  const eventName = String(context?.eventName || env.GITHUB_EVENT_NAME || "").trim();
  if (eventName !== "pull_request_target") return;
  const prUserOk = isVerifiedDependabot(pr?.user);
  const payloadSender = context?.payload?.sender;
  const senderOk = !payloadSender || isVerifiedDependabot(payloadSender);
  const defaultBranch = String(
    pr?.base?.repo?.default_branch || context?.payload?.repository?.default_branch || "",
  ).trim();
  const baseRef = String(pr?.base?.ref || "").trim();
  if (!prUserOk || !senderOk) {
    throw new Error(
      "pull_request_target review requires Dependabot actor verified by canonical DEPENDABOT_USER_ID",
    );
  }
  if (defaultBranch === "" || baseRef !== defaultBranch) {
    throw new Error(
      `pull_request_target review requires base.ref ('${baseRef}') to match default_branch ('${defaultBranch}')`,
    );
  }
  if (!sameRepo) {
    throw new Error("pull_request_target review requires same-repository PR");
  }
}

function resolveTempFile(env, key, fileName) {
  return env[key] || (env.RUNNER_TEMP ? path.join(env.RUNNER_TEMP, fileName) : "");
}

function buildCommitProvenanceList(commits) {
  if (!Array.isArray(commits)) return undefined;
  return commits.map((c) => ({
    sha: c.sha || "",
    authorId: typeof c.author?.id === "number" ? c.author.id : null,
    authorLogin: c.author?.login || "",
    authorType: c.author?.type || "",
    committerId: typeof c.committer?.id === "number" ? c.committer.id : null,
    committerLogin: c.committer?.login || "",
    committerType: c.committer?.type || "",
    verified:
      typeof c.commit?.verification?.verified === "boolean" && c.commit.verification.verified,
  }));
}

function isCommitListBoundToHead(pr, commits, expectedHeadSha) {
  const headSha = String(expectedHeadSha || "").trim();
  if (headSha === "") return true;
  if (pr.head?.sha && pr.head.sha !== headSha) return false;
  if (!Array.isArray(commits) || commits.length === 0) return false;
  const lastSha = commits[commits.length - 1]?.sha || "";
  return lastSha === headSha;
}

function buildPrMetaRecord({
  pullNumber,
  pr,
  closing,
  isDependabot,
  sameRepo,
  commits,
  expectedHeadSha,
}) {
  const provenance = buildCommitProvenanceList(commits);
  const listComplete = Array.isArray(commits)
    ? commits.length === (pr.commits || 0) && isCommitListBoundToHead(pr, commits, expectedHeadSha)
    : (pr.commits || 0) <= 250;
  return {
    pullNumber,
    baseSha: pr.base?.sha || "",
    baseRef: pr.base?.ref || "",
    title: pr.title || "",
    body: pr.body || "",
    commitsCount: pr.commits || 1,
    commitsTruncated: !listComplete,
    linkedIssues: closing.linkedIssues,
    authorKind: isDependabot ? "dependabot" : "not-dependabot",
    authorLogin: pr.user?.login || "",
    authorId: typeof pr.user?.id === "number" ? pr.user.id : null,
    authorIsBot: pr.user?.type === "Bot",
    authorAssociation: pr.author_association || "",
    isSameRepo: sameRepo,
    ...(provenance === undefined ? {} : { commits: provenance }),
  };
}

export async function fetchPrMetadataAndThreads({ github, context, core, env = process.env }) {
  const pullNumber = Number(env.PR_NUMBER);
  const pr = (await github.rest.pulls.get({ ...context.repo, pull_number: pullNumber })).data;
  if (context.payload?.pull_request) {
    const changed = baseChange(pr, checkedBaseRef(context, env), env.PR_NUMBER);
    if (changed) throw new Error(changed);
  }
  core.setOutput("base-ref", pr.base?.ref || "");
  const repoFull = `${context.repo.owner}/${context.repo.repo}`;
  const sameRepo = checkSameRepoOrigin(pr, repoFull, env, context);
  assertTrustedPullRequestTarget(pr, context, env, sameRepo);
  core.setOutput("is-same-repo", String(sameRepo));
  const isDependabot = isTrustedDependabotActor(pr.user);
  core.setOutput("is-dependabot", String(isDependabot));
  const [closing, commits, threads, openPrs] = await Promise.all([
    fetchSameRepoClosingIssues(
      github,
      context.repo,
      {
        pullNumber,
        // https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue
        pullBody: pr.base?.ref === pr.base?.repo?.default_branch ? pr.body : "",
      },
      core,
      env,
    ),
    typeof github.paginate === "function" && typeof github.rest?.pulls?.listCommits === "function"
      ? github.paginate(github.rest.pulls.listCommits, {
          ...context.repo,
          pull_number: pullNumber,
          per_page: 100,
        })
      : Promise.resolve(null),
    fetchPaginatedReviewThreads(github, context.repo, pullNumber),
    env.OVERLAP_OPEN_PRS_FILE
      ? fetchOpenPullRequestFiles(github, context.repo, pullNumber)
      : Promise.resolve(null),
  ]);
  const metaFile = resolveTempFile(env, "META_FILE", "pr-meta.json");
  const dependabotFile = resolveTempFile(env, "DEPENDABOT_FILE", "dependabot-pr-data.json");
  const threadsFile = resolveTempFile(env, "THREADS_FILE", "pr-threads-input.json");
  fs.writeFileSync(
    metaFile,
    JSON.stringify(
      buildPrMetaRecord({
        pullNumber,
        pr,
        closing,
        isDependabot,
        sameRepo,
        commits,
        expectedHeadSha: env.HEAD_SHA,
      }),
    ),
    "utf8",
  );
  if (isDependabot && commits) {
    fs.writeFileSync(
      dependabotFile,
      JSON.stringify({
        repository: repoFull,
        pr: {
          authorLogin: pr.user?.login || "",
          authorId: pr.user?.id,
          title: pr.title || "",
          body: pr.body || "",
          headSha: env.HEAD_SHA,
          headRef: pr.head?.ref || "",
        },
        commits: commits.map((c) => ({
          sha: c.sha,
          authorId: c.author?.id,
          authorLogin: c.author?.login || "",
          committerId: c.committer?.id,
          verified:
            typeof c.commit?.verification?.verified === "boolean" && c.commit.verification.verified,
          verificationReason: c.commit?.verification?.reason || "",
          message: c.commit?.message || "",
        })),
        commitsTruncated: commits.length !== (pr.commits || 0),
      }),
      "utf8",
    );
  }
  core.setOutput("context-artifact", `automation-pr-context-${pullNumber}-${env.RUN_ATTEMPT}`);
  core.setOutput(
    "partitions-artifact",
    `automation-pr-partitions-${pullNumber}-${env.RUN_ATTEMPT}`,
  );

  fs.writeFileSync(threadsFile, JSON.stringify({ threads }), "utf8");

  if (env.OVERLAP_OPEN_PRS_FILE && openPrs) {
    fs.writeFileSync(
      env.OVERLAP_OPEN_PRS_FILE,
      JSON.stringify({ openPullRequests: openPrs }),
      "utf8",
    );
  }
}

function findNeedsSessionLabel(pr) {
  if (!Array.isArray(pr?.labels)) return null;
  for (const label of pr.labels) {
    const name = typeof label === "string" ? label : label?.name;
    if (typeof name === "string" && name.trim().toLowerCase() === NEEDS_SESSION_LABEL) {
      return name;
    }
  }
  return null;
}

function extractShaTokens(rawValue) {
  if (typeof rawValue !== "string" || rawValue.trim() === "") return [];
  const matches = rawValue.match(SHA_TOKEN_RE);
  return matches ? matches.map((token) => token.toLowerCase()) : [];
}

function shaMatchesHead(candidate, headSha) {
  return headSha.startsWith(candidate) || candidate.startsWith(headSha);
}

function hasEscalatingUnblockStatus(unblockMarkers) {
  return unblockMarkers.some((marker) =>
    UNBLOCK_NEEDS_SESSION_STATUSES.has(
      String(marker.meta.status || "")
        .trim()
        .toLowerCase(),
    ),
  );
}

function extractEscalationTokensFromComment(comment) {
  if (!isTrustedAutomationBotComment(comment) || typeof comment.body !== "string") {
    return null;
  }
  const body = comment.body;
  const unblockMarkers = listStickyMarkers(body, "unblock-pull-request");
  const isUnblockEscalation = hasEscalatingUnblockStatus(unblockMarkers);
  const isMergeQueueEscalation = MERGE_QUEUE_ESCALATION_MARKER_RE.test(body);
  if (!isUnblockEscalation && !isMergeQueueEscalation) {
    return null;
  }
  const tokens = [];
  if (isUnblockEscalation) {
    for (const marker of unblockMarkers) {
      tokens.push(...extractShaTokens(marker.meta.sha));
    }
  }
  if (isMergeQueueEscalation) {
    for (const match of body.matchAll(MERGE_QUEUE_FINGERPRINT_RE)) {
      tokens.push(...extractShaTokens(match[1]));
    }
  }
  return tokens;
}

function parseTimestampMs(value) {
  if (typeof value !== "string" || value.trim() === "") return Number.NaN;
  return Date.parse(value);
}

function commentTimestampMs(comment) {
  return parseTimestampMs(comment?.updated_at || comment?.created_at);
}

function hasOnlyStaleAutomatedEscalations(comments, normalizedHeadSha, labeledAtMs) {
  if (!Array.isArray(comments) || !Number.isFinite(labeledAtMs)) {
    return false;
  }
  let staleCount = 0;
  let newestStaleCommentAtMs = Number.NEGATIVE_INFINITY;
  for (const comment of comments) {
    const tokens = extractEscalationTokensFromComment(comment);
    if (tokens === null) continue;
    if (tokens.length === 0 || tokens.some((token) => shaMatchesHead(token, normalizedHeadSha))) {
      return false;
    }
    staleCount += 1;
    const commentMs = commentTimestampMs(comment);
    if (Number.isFinite(commentMs) && commentMs > newestStaleCommentAtMs) {
      newestStaleCommentAtMs = commentMs;
    }
  }
  return (
    staleCount > 0 &&
    Number.isFinite(newestStaleCommentAtMs) &&
    labeledAtMs <= newestStaleCommentAtMs + LABEL_EVENT_GRACE_MS
  );
}

function isHttp404(error) {
  return error?.status === 404 || error?.response?.status === 404;
}

async function listIssueEvents({ github, repo, issueNumber }) {
  if (typeof github?.rest?.issues?.listEvents !== "function") {
    return null;
  }
  if (typeof github.paginate === "function") {
    const paged = await github.paginate(github.rest.issues.listEvents, {
      ...repo,
      issue_number: issueNumber,
      per_page: ISSUE_EVENTS_PER_PAGE,
    });
    return Array.isArray(paged) ? paged : null;
  }
  const collected = [];
  for (let page = 1; page <= MAX_ISSUE_EVENT_PAGES; page += 1) {
    const res = await github.rest.issues.listEvents({
      ...repo,
      issue_number: issueNumber,
      per_page: ISSUE_EVENTS_PER_PAGE,
      page,
    });
    const batch = Array.isArray(res?.data) ? res.data : [];
    collected.push(...batch);
    if (batch.length < ISSUE_EVENTS_PER_PAGE) return collected;
  }
  return null;
}

function findLatestNeedsSessionLabelEvent(events) {
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (
      ev?.event === "labeled" &&
      String(ev?.label?.name || "")
        .trim()
        .toLowerCase() === NEEDS_SESSION_LABEL
    ) {
      return ev;
    }
  }
  return null;
}

async function resolveTrustedLabelEventTimestamp({ github, repo, core, prNum, labelName }) {
  let events;
  try {
    events = await listIssueEvents({ github, repo, issueNumber: prNum });
  } catch (err) {
    core.warning?.(
      `Could not read issue events for #${prNum} before checking stale '${labelName}' label: ${err?.message || String(err)}`,
    );
    return Number.NaN;
  }
  const latestEvent = findLatestNeedsSessionLabelEvent(events);
  if (!latestEvent?.actor || !isTrustedAutomationBotComment({ user: latestEvent.actor })) {
    return Number.NaN;
  }
  return parseTimestampMs(latestEvent.created_at);
}

async function loadCommentsForLabelCheck({ github, repo, prNum, env, loadedComments }) {
  if (Array.isArray(loadedComments)) return loadedComments;
  if (env.COMMENTS_FILE && fs.existsSync(env.COMMENTS_FILE)) {
    return JSON.parse(fs.readFileSync(env.COMMENTS_FILE, "utf8"));
  }
  if (
    typeof github?.paginate !== "function" &&
    typeof github?.rest?.issues?.listComments !== "function"
  ) {
    return null;
  }
  return listIssueComments({ github, repo, issueNumber: prNum });
}

async function resolveCommentsForLabelCheck({
  github,
  repo,
  core,
  prNum,
  env,
  loadedComments,
  labelName,
}) {
  try {
    return await loadCommentsForLabelCheck({
      github,
      repo,
      prNum,
      env,
      loadedComments,
    });
  } catch (err) {
    core.warning?.(
      `Could not read comments for #${prNum} before checking stale '${labelName}' label: ${err?.message || String(err)}`,
    );
    return null;
  }
}

async function removeLabelBestEffort({ github, repo, core, prNum, labelName, shortSha }) {
  if (typeof github?.rest?.issues?.removeLabel !== "function") return;
  try {
    await github.rest.issues.removeLabel({
      ...repo,
      issue_number: prNum,
      name: labelName,
    });
    core.info?.(
      `Cleared stale '${labelName}' label on #${prNum} after passing review on ${shortSha}.`,
    );
  } catch (err) {
    if (isHttp404(err)) return;
    core.warning?.(
      `Could not clear stale '${labelName}' label on #${prNum}: ${err?.message || String(err)}`,
    );
  }
}

async function resolveLivePrForLabelCheck({ github, context, core, prNum, livePr }) {
  if (livePr || typeof github?.rest?.pulls?.get !== "function") {
    return livePr;
  }
  try {
    return (
      await github.rest.pulls.get({
        ...context.repo,
        pull_number: prNum,
      })
    )?.data;
  } catch (err) {
    core.warning?.(
      `Could not read PR #${prNum} before checking stale '${NEEDS_SESSION_LABEL}' label: ${err?.message || String(err)}`,
    );
    return null;
  }
}

function isFreshOpenHead(pr, normalizedHeadSha) {
  const liveHeadSha = String(pr?.head?.sha || "")
    .trim()
    .toLowerCase();
  return (
    pr?.state === "open" &&
    !pr?.merged &&
    SHA_HEX_RE.test(normalizedHeadSha) &&
    liveHeadSha === normalizedHeadSha
  );
}

async function clearStaleNeedsSessionLabel({
  github,
  context,
  core,
  env,
  prNum,
  livePr,
  loadedComments,
}) {
  const pr = await resolveLivePrForLabelCheck({
    github,
    context,
    core,
    prNum,
    livePr,
  });
  const needsSessionLabel = findNeedsSessionLabel(pr);
  if (!needsSessionLabel) return;

  const normalizedHeadSha = String(env.HEAD_SHA || "")
    .trim()
    .toLowerCase();
  if (!isFreshOpenHead(pr, normalizedHeadSha)) return;

  const labeledAtMs = await resolveTrustedLabelEventTimestamp({
    github,
    repo: context.repo,
    core,
    prNum,
    labelName: needsSessionLabel,
  });
  if (!Number.isFinite(labeledAtMs)) return;

  const comments = await resolveCommentsForLabelCheck({
    github,
    repo: context.repo,
    core,
    prNum,
    env,
    loadedComments,
    labelName: needsSessionLabel,
  });
  if (!hasOnlyStaleAutomatedEscalations(comments, normalizedHeadSha, labeledAtMs)) {
    return;
  }
  await removeLabelBestEffort({
    github,
    repo: context.repo,
    core,
    prNum,
    labelName: needsSessionLabel,
    shortSha: normalizedHeadSha.slice(0, 7),
  });
}

async function applyNeedsHumanHoldLabel({ github, repo, core, prNum }) {
  if (typeof github?.rest?.issues?.addLabels !== "function") return;
  try {
    await github.rest.issues.addLabels({
      ...repo,
      issue_number: prNum,
      labels: [NEEDS_HUMAN_LABEL],
    });
    core.info?.(`Applied '${NEEDS_HUMAN_LABEL}' hold label on #${prNum}.`);
  } catch (err) {
    core.warning?.(
      `Could not apply '${NEEDS_HUMAN_LABEL}' label on #${prNum}: ${err?.message || String(err)}`,
    );
  }
}

function provenanceSuffix(provenance) {
  return provenance ? `, provenance: ${provenance}` : "";
}

export async function publishPrVerdict({ github, context, core, env = process.env }) {
  const checkedBase = checkedBaseRef(context, env);
  let livePr = null;
  if (context.payload?.pull_request || checkedBase) {
    livePr = (
      await github.rest.pulls.get({
        ...context.repo,
        pull_number: Number(env.PR_NUMBER),
      })
    ).data;
    const changed = baseChange(livePr, checkedBase, env.PR_NUMBER);
    if (changed) {
      core.setOutput("code-review-verdict", "skip");
      core.setOutput("security-review-verdict", "skip");
      core.setOutput("spec-verify-status", "hold");
      core.setOutput("verify-hold", "true");
      core.setOutput("auto-resolved-threads", "0");
      core.setOutput("pipeline-outcome", "fail");
      core.setFailed(changed);
      return;
    }
  }
  core.exportVariable("TELEMETRY_BASE_REF", checkedBase);
  const reduced = JSON.parse(env.REDUCED_JSON || "{}");
  let resolvedCount = 0;

  if (env.CTX_RESULT === "success") {
    const autoIds = JSON.parse(env.AUTO_RESOLVE_IDS || "[]");
    for (const threadId of autoIds) {
      if (typeof threadId !== "string" || threadId === "") continue;
      try {
        const res = await github.graphql(RESOLVE_REVIEW_THREAD_MUTATION, {
          threadId,
        });
        if (res?.resolveReviewThread?.thread?.isResolved) resolvedCount += 1;
      } catch (error) {
        core.info(`Could not resolve thread ${threadId}: ${error.message}`);
      }
    }
  }

  const codeVerdict = String(reduced.codeVerdict || "fail");
  const codeProvenance = String(reduced.codeProvenance || "");
  const secVerdict = String(reduced.securityVerdict || "fail");
  const secProvenance = String(reduced.securityProvenance || "");
  const secSkipReason = String(reduced.securitySkipReason || "");
  const specStatus = String(reduced.specStatus || "hold");
  const specProvenance = String(reduced.specProvenance || "");
  const verifyHold = Boolean(reduced.verifyHold);
  const outcome = String(reduced.pipelineOutcome || "fail");
  const reasons = Array.isArray(reduced.failureReasons) ? reduced.failureReasons : [];
  const holdReasons = Array.isArray(reduced.holdReasons) ? reduced.holdReasons : [];

  core.setOutput("code-review-verdict", codeVerdict);
  core.setOutput("security-review-verdict", secVerdict);
  core.setOutput("spec-verify-status", specStatus);
  core.setOutput("verify-hold", String(verifyHold));
  core.setOutput("auto-resolved-threads", String(resolvedCount));
  core.setOutput("pipeline-outcome", outcome);

  const stageStatus = outcome === "pass" ? "pass" : outcome === "hold" ? "hold" : "fail";
  const summaryFindings = Array.isArray(reduced.findingsSummary) ? reduced.findingsSummary : [];
  const codeMetric = `${codeVerdict} (${reduced.codeFindingsCount ?? "unknown"} finding(s)${provenanceSuffix(codeProvenance)})`;
  const secMetric =
    secVerdict === "skip" && secSkipReason
      ? `skip (reason: ${secSkipReason})`
      : `${secVerdict} (${reduced.securityFindingsCount ?? "unknown"} finding(s)${provenanceSuffix(secProvenance)})`;

  const summaryInput = {
    stageId: `review-pull-request (PR #${env.PR_NUMBER})`,
    status: stageStatus,
    summary:
      reasons.length > 0
        ? reasons.join("; ")
        : holdReasons.length > 0
          ? holdReasons.join("; ")
          : `Review ${outcome} at ${(env.HEAD_SHA || "").slice(0, 7)}`,
    metrics: {
      headSha: (env.HEAD_SHA || "").slice(0, 7),
      diffCoverage: `${env.COVERAGE_MODE || "full"} (${env.PARTITION_COUNT || "1"} partition(s))`,
      mergeRisk: `${env.RISK_TIER || "unknown"} (${env.RISK_SCORE || "0"}/100, escalated=${env.RISK_ESC || "false"})`,
      dependabotTier:
        env.DEPENDABOT_TIER && env.DEPENDABOT_TIER !== "not-dependabot"
          ? `${env.DEPENDABOT_TIER}${env.DEPENDABOT_REASONS ? ` (${env.DEPENDABOT_REASONS})` : ""}`
          : "n/a",
      codeReview: codeMetric,
      securityReview: secMetric,
      specVerify: `${specStatus} (verifyHold=${verifyHold}${provenanceSuffix(specProvenance)})`,
      botThreadsResolved: `${resolvedCount} (invariant-protected: ${env.INVARIANT_COUNT || "0"})`,
      pipelineOutcome: outcome,
    },
  };
  if (env.SUMMARY_PAYLOAD) {
    fs.writeFileSync(env.SUMMARY_PAYLOAD, JSON.stringify(summaryInput), "utf8");
  }
  if (env.WRITE_STEP_SUMMARY === "true" && env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${renderStageStepSummary(summaryInput)}\n`, "utf8");
  }

  const prNum = Number(env.PR_NUMBER || "0");
  let loadedComments = null;
  if (Number.isInteger(prNum) && prNum > 0 && env.COMMENT_OUT && fs.existsSync(env.COMMENT_OUT)) {
    try {
      const comments =
        env.COMMENTS_FILE && fs.existsSync(env.COMMENTS_FILE)
          ? JSON.parse(fs.readFileSync(env.COMMENTS_FILE, "utf8"))
          : await listIssueComments({
              github,
              repo: context.repo,
              issueNumber: prNum,
            });
      loadedComments = comments;
      const existing = findLatestTrustedStickyComment({
        comments,
        markers: TRUSTED_VERDICT_MARKERS,
      });
      const headRef = String(env.HEAD_REF || context?.payload?.pull_request?.head?.ref || "");
      if (
        existing ||
        headRef.startsWith("version-bump/") ||
        outcome !== "pass" ||
        summaryFindings.length > 0 ||
        codeProvenance !== "" ||
        secProvenance !== "" ||
        specProvenance !== "" ||
        secSkipReason !== "" ||
        reduced.hasUnseenFileLines ||
        (Array.isArray(reduced.advisoryReasons) && reduced.advisoryReasons.length > 0)
      ) {
        const body = fs.readFileSync(env.COMMENT_OUT, "utf8");
        await upsertIssueComment({
          github,
          repo: context.repo,
          issueNumber: prNum,
          body,
          existingCommentId: existing?.id ?? null,
          tolerateNotFound: true,
          tolerateForbidden: true,
        });
      }
    } catch (err) {
      core.warning(`Could not post PR verdict comment on #${prNum}: ${err.message}`);
    }
  }

  if (Number.isInteger(prNum) && prNum > 0 && reduced.mergeRiskHold) {
    await applyNeedsHumanHoldLabel({
      github,
      repo: context.repo,
      core,
      prNum,
    });
  }

  if (reduced.shouldSetFailed || outcome !== "pass") {
    const stopReasons = reasons.length > 0 ? reasons : holdReasons;
    core.setFailed(
      `Review Pull Request stopped (${outcome}): ${stopReasons.join("; ") || "fail-closed policy gate"}`,
    );
    return;
  }

  if (Number.isInteger(prNum) && prNum > 0) {
    await clearStaleNeedsSessionLabel({
      github,
      context,
      core,
      env,
      prNum,
      livePr,
      loadedComments,
    });
  }
}
