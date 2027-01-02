import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

import { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } from "#automation-core/code-hosting";

import { resolveReport } from "./resolve.mjs";

const require = createRequire(import.meta.url);
const {
  DEPENDENCY,
  commitMessage,
  policyWith,
} = require("../automerge-dependabot/fleet-fixtures.cjs");

export const REPO = "acme/app";
export const NUMBER = 9;
export const HEAD = "a".repeat(40);
export const GROUP = "b".repeat(40);
export const CONTEXT = "Pull Request Review";
export const HUMAN = { id: 501, login: "maintainer", type: "User" };
export const SYNC = { id: 502, login: "melodic-standards-sync[bot]", type: "Bot" };
const RELEASE = { id: 503, login: "melodic-release[bot]", type: "Bot" };
export const LANES = { id: 504, login: "melodic-automation-lanes[bot]", type: "Bot" };
const DEPENDABOT = { id: DEPENDABOT_USER_ID, login: "dependabot[bot]", type: "Bot" };
export const MANAGED = ".editorconfig";

const standardsDir = mkdtempSync(path.join(os.tmpdir(), "review-status-"));
after(() => rmSync(standardsDir, { recursive: true, force: true }));
for (const [file, content] of [
  ["distribution/dest-paths.json", JSON.stringify({ targets: { [REPO]: [MANAGED] } })],
  [
    "components/trusted-actors/trusted-actors.json",
    JSON.stringify({
      version: 1,
      actors: [
        { id: HUMAN.id, login: HUMAN.login, kind: "human" },
        ...[SYNC, RELEASE, LANES].map(({ id, login }) => ({ id, login, kind: "bot" })),
      ],
    }),
  ],
  ["components/dependabot-policy/policy.json", policyWith([])],
]) {
  const target = path.join(standardsDir, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

const verification = { verified: true, reason: "valid" };
export const commitBy = (author, message = "chore: change") => ({
  sha: HEAD,
  author,
  committer: { id: WEB_FLOW_USER_ID },
  commit: { message, verification },
});
export const pullBy = (user, ref, overrides = {}) => ({
  number: NUMBER,
  state: "open",
  title: "chore: change",
  user,
  head: { sha: HEAD, ref, repo: { full_name: REPO } },
  base: { ref: "main", sha: GROUP, repo: { default_branch: "main" } },
  labels: [],
  commits: 1,
  changed_files: 1,
  ...overrides,
});
export const sync = (file = { filename: MANAGED, status: "modified" }, author = SYNC) => ({
  pr: pullBy(SYNC, "chore/standards-sync"),
  commits: [commitBy(author)],
  files: [file],
});
export const release = (file) => ({
  pr: pullBy(RELEASE, "release/next"),
  commits: [commitBy(RELEASE)],
  files: [file],
});
export const update = (type, to) => ({
  pr: pullBy(DEPENDABOT, `dependabot/github_actions/${DEPENDENCY}-7`, {
    title: `build: bump ${DEPENDENCY} from 6.0.0 to ${to}`,
  }),
  commits: [commitBy(DEPENDABOT, commitMessage("6.0.0", to, type))],
  files: [{ filename: ".github/workflows/ci.yml", status: "modified" }],
});

export const status = (
  creator,
  state,
  context = CONTEXT,
  description = "Review outcome: pass",
) => ({ creator, state, context, description });
export const LABEL_HOLD = {
  prNumber: NUMBER,
  sha: HEAD,
  state: "pending",
  description: "Waits for a person: label needs-human",
};
export const labelHold = status(LANES, "pending", CONTEXT, LABEL_HOLD.description);
export const reviewHold = status(LANES, "pending", CONTEXT, "Waits for a person: see the review");
export const labeled = (scenario = {}, name = "needs-human") => ({
  ...scenario,
  pr: { ...(scenario.pr ?? pullBy(HUMAN, "feat/change")), labels: [{ name }] },
});

const REVIEWED = { protection_rules: [{ type: "required_reviewers", reviewers: [{}] }] };

export const report = async ({
  pr = pullBy(HUMAN, "feat/change"),
  commits = [],
  files = [],
  statuses = [],
  earlier: { commits: earlierCommits = [], rewrittenAt = "", isPartial = false } = {},
  reviewOutcome = "",
  approvalEnvironment = "",
  approvalAnswer = null,
  approvals = [],
  environment = REVIEWED,
  mergeGroup = null,
  comments = [],
  hasPassedReview = () => false,
  noReview = "",
  needsApproval = false,
  changed: { edits = [], deletions = [] } = {},
}) => {
  const answers = [
    [/\/commits\/\w+\/pulls/u, [pr]],
    [/\/commits\/\w+\/statuses/u, statuses],
    [/\/pulls\/\d+\/commits/u, commits],
    [/\/pulls\/\d+\/files/u, files],
    [/\/pulls\/\d+$/u, pr],
    [/\/comments/u, comments],
    [/\/actions\/runs\/77\/approvals$/u, approvals],
    [/\/environments\/merge-approval$/u, environment],
  ];
  const request = async (route) => {
    const answer = answers.find(([pattern]) => pattern.test(route));
    if (!answer) throw Object.assign(new Error("HTTP 404"), { status: 404 });
    const page = Number(new URL(route, "https://api.example.invalid").searchParams.get("page"));
    const [, body] = answer;
    if (body instanceof Error) throw body;
    return { json: async () => (page ? body.slice((page - 1) * 100, page * 100) : body) };
  };
  const commitNodes = [...earlierCommits, { oid: HEAD, status: null }];
  const changes = {
    repository: {
      pullRequest: { comments: { nodes: edits }, timelineItems: { nodes: deletions } },
    },
  };
  const earlier = () => ({
    repository: {
      pullRequest: {
        commits: {
          nodes: commitNodes.map((commit) => ({ commit })),
          pageInfo: { hasPreviousPage: isPartial },
        },
        timelineItems: { nodes: rewrittenAt ? [{ createdAt: rewrittenAt }] : [] },
      },
    },
  });
  const graphql = async (query) => (query.includes("ChangedComments") ? changes : earlier());
  return resolveReport({
    request,
    graphql,
    repository: REPO,
    headSha: HEAD,
    noReview,
    needsApproval,
    reviewOutcome,
    approvalEnvironment,
    approvalAnswer,
    mergeGroup,
    statusWriterId: LANES.id,
    trustedPeople: new Set([HUMAN.id]),
    standardsDir,
    hasPassedReview,
  });
};
