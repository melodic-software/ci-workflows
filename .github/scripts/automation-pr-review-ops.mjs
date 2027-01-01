import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { BOT_ACTORS, DEPENDABOT_USER_ID } from "#automation-core/code-hosting";

import { inRepository, readLinkedIssues } from "../actions/_shared/linked-references.mjs";
import {
  isTrustedAccount,
  readTrustedList,
} from "../actions/check-trusted-trigger/trusted-actors.mjs";
import {
  clearStaleHoldLabels,
  holdForPerson,
  NO_REVIEW_HOLD,
  PIPELINE_OUTCOME,
  reportVerdictStop,
} from "./automation-pr-review-holds.mjs";
import {
  publishReviewOutputs,
  publishVerdictComment,
  resolveBotThreads,
  writeReviewSummary,
} from "./automation-pr-review-verdict.mjs";

const PR_REVIEW_THREADS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewThreads(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { id isResolved isOutdated path comments(first: 1) { nodes { body author { __typename login } } } } } } } }";

const OPEN_PRS_OVERLAP_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { pullRequests(states: OPEN, first: 30, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number title headRefName isDraft files(first: 100) { nodes { path } } } } } }";

const MAX_REVIEW_THREAD_PAGES = 20;
const MAX_OPEN_PR_PAGES = 4;
const MAX_CLOSING_ISSUES = 10;
const ISSUE_TEXTS_QUERY =
  "query($ids:[ID!]!){nodes(ids:$ids){... on Issue{number body authorAssociation author{__typename login ... on User{databaseId}} editor{__typename login} lastEditedAt userContentEdits(first:20){totalCount nodes{editor{__typename login}}}}}}";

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

async function fetchSameRepoClosingIssues(github, repo, { node_id: pullId, number }, core, env) {
  const ask = (query, variables) => github.graphql(query, variables);
  const links = await readLinkedIssues(ask, [pullId]);
  const linked = inRepository(links.get(pullId), `${repo.owner}/${repo.repo}`);
  const open = linked.filter(({ state }) => state === "OPEN");
  if (open.length < linked.length) {
    core.info(`Ignored ${linked.length - open.length} closed closing issue(s) for #${number}`);
  }
  if (open.length > MAX_CLOSING_ISSUES) {
    core.info(
      `#${number} closes ${open.length} open issues; spec-verify reads the first ${MAX_CLOSING_ISSUES}`,
    );
  }
  const ids = open.slice(0, MAX_CLOSING_ISSUES).map(({ id }) => id);
  if (ids.length === 0) return [];
  const { nodes } = await ask(ISSUE_TEXTS_QUERY, { ids });
  if (nodes.includes(null)) {
    throw new Error(`GitHub did not return every issue linked to #${number}`);
  }
  const { humans } = readTrustedList(env, (message) => core.warning(message));
  const trusted = nodes.filter((issue) => isTrustedIssueBody(issue, humans));
  if (trusted.length < nodes.length) {
    core.info(
      `Ignored ${nodes.length - trusted.length} closing issue(s) for #${number} whose author is neither an organization member nor a listed person, or whose edit history is incomplete or includes another account`,
    );
  }
  return trusted.map((issue) => ({ number: issue.number, body: issue.body || "" }));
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
  linkedIssues,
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
    headRef: pr.head?.ref || "",
    title: pr.title || "",
    body: pr.body || "",
    commitsCount: pr.commits || 1,
    commitsTruncated: !listComplete,
    linkedIssues,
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
  const [linkedIssues, commits, threads, openPrs] = await Promise.all([
    fetchSameRepoClosingIssues(github, context.repo, pr, core, env),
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
        linkedIssues,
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

  writeReviewThreads(threadsFile, threads, env.OVERLAP_OPEN_PRS_FILE, openPrs);
}

function writeReviewThreads(threadsFile, threads, overlapFile, openPrs) {
  fs.writeFileSync(threadsFile, JSON.stringify({ threads }), "utf8");

  if (overlapFile && openPrs) {
    fs.writeFileSync(overlapFile, JSON.stringify({ openPullRequests: openPrs }), "utf8");
  }
}

export async function publishPrVerdict({ github, context, core, env = process.env }) {
  const checkedBase = checkedBaseRef(context, env);
  let livePr = null;
  if (context.payload?.pull_request || checkedBase) {
    livePr = (await github.rest.pulls.get({ ...context.repo, pull_number: Number(env.PR_NUMBER) }))
      .data;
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
  const resolvedCount = await resolveBotThreads(github, core, env);
  const verdict = publishReviewOutputs(core, reduced, resolvedCount);
  const { outcome } = verdict;
  writeReviewSummary(env, verdict);

  const prNum = Number(env.PR_NUMBER || "0");
  const hasPullRequest = Number.isInteger(prNum) && prNum > 0;
  const target = { github, repo: context.repo, core, prNum, livePr };
  const { hold, holdError } = hasPullRequest
    ? await holdForPerson(target, { env, reduced })
    : NO_REVIEW_HOLD;
  const loadedComments = hasPullRequest
    ? await publishVerdictComment({ target, context, env, reduced, verdict, hold })
    : null;

  if (reduced.shouldSetFailed || outcome !== PIPELINE_OUTCOME.PASS) {
    const isStatusRequired = env.REVIEW_STATUS_REQUIRED === "true";
    reportVerdictStop({ ...verdict, core, prNum, hold, holdError, isStatusRequired });
    return;
  }
  if (hasPullRequest) await clearStaleHoldLabels({ ...target, env, loadedComments, reduced });
}
