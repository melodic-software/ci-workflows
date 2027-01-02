import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import { DEPENDABOT_USER_ID, WEB_FLOW_USER_ID } from "#automation-core/code-hosting";

import { describeLocalReview, describeReport, resolveReport } from "./resolve.mjs";

const require = createRequire(import.meta.url);
const {
  DEPENDENCY,
  commitMessage,
  policyWith,
} = require("../automerge-dependabot/fleet-fixtures.cjs");

const REPO = "acme/app";
const NUMBER = 9;
const HEAD = "a".repeat(40);
const GROUP = "b".repeat(40);
const CONTEXT = "Pull Request Review";
const HUMAN = { id: 501, login: "maintainer", type: "User" };
const SYNC = { id: 502, login: "melodic-standards-sync[bot]", type: "Bot" };
const RELEASE = { id: 503, login: "melodic-release[bot]", type: "Bot" };
const LANES = { id: 504, login: "melodic-automation-lanes[bot]", type: "Bot" };
const DEPENDABOT = { id: DEPENDABOT_USER_ID, login: "dependabot[bot]", type: "Bot" };
const MANAGED = ".editorconfig";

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
const commitBy = (author, message = "chore: change") => ({
  sha: HEAD,
  author,
  committer: { id: WEB_FLOW_USER_ID },
  commit: { message, verification },
});
const pullBy = (user, ref, overrides = {}) => ({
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
const sync = (file = { filename: MANAGED, status: "modified" }, author = SYNC) => ({
  pr: pullBy(SYNC, "chore/standards-sync"),
  commits: [commitBy(author)],
  files: [file],
});
const release = (file) => ({
  pr: pullBy(RELEASE, "release/next"),
  commits: [commitBy(RELEASE)],
  files: [file],
});
const update = (type, to) => ({
  pr: pullBy(DEPENDABOT, `dependabot/github_actions/${DEPENDENCY}-7`, {
    title: `build: bump ${DEPENDENCY} from 6.0.0 to ${to}`,
  }),
  commits: [commitBy(DEPENDABOT, commitMessage("6.0.0", to, type))],
  files: [{ filename: ".github/workflows/ci.yml", status: "modified" }],
});

const status = (creator, state, context = CONTEXT, description = "Review outcome: pass") => ({
  creator,
  state,
  context,
  description,
});
const LABEL_HOLD = {
  prNumber: NUMBER,
  sha: HEAD,
  state: "pending",
  description: "Waits for a person: label needs-human",
};
const labelHold = status(LANES, "pending", CONTEXT, LABEL_HOLD.description);
const reviewHold = status(LANES, "pending", CONTEXT, "Waits for a person: see the review");
const labeled = (scenario = {}, name = "needs-human") => ({
  ...scenario,
  pr: { ...(scenario.pr ?? pullBy(HUMAN, "feat/change")), labels: [{ name }] },
});

const REVIEWED = { protection_rules: [{ type: "required_reviewers", reviewers: [{}] }] };

const report = async ({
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
  const graphql = async () => ({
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

describe("the status on the head commit", () => {
  for (const [reviewOutcome, state, description] of [
    ["pass", "success", "Review outcome: pass"],
    ["hold", "pending", "Waits for a person: see the review"],
    ["fail", "failure", "Review outcome: fail"],
  ]) {
    test(`is ${state} after the review outcome ${reviewOutcome}`, async () => {
      assert.deepEqual(await report({ reviewOutcome }), {
        prNumber: NUMBER,
        sha: HEAD,
        state,
        description,
      });
    });
  }

  const RESET = "2026-12-11T08:00:00.000Z";
  const verdictComment = (meta, { user = LANES, sha = HEAD } = {}) => ({
    user,
    body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${sha} ${meta} -->`,
  });
  const UNTIL = "AI review is down until 2026-12-11T08:00:00Z";
  const UNKNOWN = "AI review is down";
  const ordinary = (resetsAt) => `outcome=waiting resets_at=${resetsAt}`;
  const unreviewed = (reason) => ({
    prNumber: NUMBER,
    sha: HEAD,
    state: "success",
    description: `NOT reviewed: ${reason}. Review locally before merging.`,
  });
  for (const [name, comments, reason] of [
    ["names the time of the verdict comment", [verdictComment(ordinary(RESET))], UNTIL],
    [
      "names the time of the newest verdict comment",
      [verdictComment(ordinary("2026-12-09T08:00:00.000Z")), verdictComment(ordinary(RESET))],
      UNTIL,
    ],
    ["has no time when the comment names none", [verdictComment("outcome=waiting")], UNKNOWN],
    ["ignores text that is no time", [verdictComment(ordinary("soon"))], UNKNOWN],
  ]) {
    test(`is a success that claims no review while the AI review is down and ${name}`, async () => {
      const decided = await report({ reviewOutcome: "waiting", comments });
      assert.deepEqual(decided, unreviewed(reason));
      assert.ok(decided.description.length <= 140);
    });
  }

  const down = { reviewOutcome: "waiting", comments: [verdictComment(ordinary(RESET))] };
  const sensitive = [verdictComment(`outcome=waiting resets_at=${RESET}`)];

  for (const [name, comments, reason] of [
    ["a security-sensitive change", sensitive, UNTIL],
    ["a change without a verdict comment", [], UNKNOWN],
    [
      "a verdict comment that claims no approval is needed",
      [verdictComment("outcome=waiting needs_approval=false")],
      UNKNOWN,
    ],
    ["a comment of someone else", [verdictComment(ordinary(RESET), { user: HUMAN })], UNKNOWN],
    ["a comment on another commit", [verdictComment(ordinary(RESET), { sha: GROUP })], UNKNOWN],
  ]) {
    test(`waits for approval while the AI review is down with ${name}`, async () => {
      const scenario = { reviewOutcome: "waiting", comments, needsApproval: true };
      const pending = { prNumber: NUMBER, sha: HEAD, state: "pending" };
      const rest = `security-sensitive change, NOT reviewed, ${reason}`;
      const asked = await report({ ...scenario, approvalEnvironment: "merge-approval" });
      assert.deepEqual(asked, {
        ...pending,
        description: `Waits for approval: ${rest}`,
        approvalEnvironment: "merge-approval",
      });
      const unasked = await report(scenario);
      assert.deepEqual(unasked, { ...pending, description: `Waits for the AI review: ${rest}` });
      for (const { description } of [asked, unasked]) assert.ok(description.length <= 140);
    });
  }

  test("asks for approval again when the review of a sensitive change is down again", async () => {
    const description = `Waits for approval: security-sensitive change, NOT reviewed, ${UNKNOWN}`;
    const statuses = [status(LANES, "pending", CONTEXT, description)];
    const scenario = { ...down, comments: sensitive, needsApproval: true, statuses };
    const { approvalEnvironment } = await report({
      ...scenario,
      approvalEnvironment: "merge-approval",
    });
    assert.equal(approvalEnvironment, "merge-approval");
  });

  for (const [name, statuses] of [
    ["failed", [status(LANES, "failure", CONTEXT, "Review outcome: fail")]],
    ["was rejected", [status(LANES, "failure", CONTEXT, "Review outcome: rejected")]],
    ["holds", [reviewHold]],
    ["waits for approval", [status(LANES, "pending", CONTEXT, "Waits for approval")]],
    ["failed before the label", [labelHold, status(LANES, "failure")]],
  ]) {
    test(`keeps blocking when an earlier review of the commit ${name}`, async () => {
      assert.equal(await report({ ...down, statuses }), null);
      assert.equal(await report({ noReview: "paused", statuses }), null);
    });
  }

  test("asks again for the approval of a held commit when its new review is down", async () => {
    const statuses = [status(LANES, "pending", CONTEXT, "Waits for approval")];
    const asked = await report({ ...down, statuses, approvalEnvironment: "merge-approval" });
    assert.equal(asked.state, "pending");
    assert.equal(asked.description, "Waits for approval");
    assert.equal(asked.approvalEnvironment, "merge-approval");
  });

  test("the job summary asks for a local review, and tells to merge only what may merge", () => {
    const say = (state, description) => describeLocalReview({ state, description });
    const open = say("success", "NOT reviewed: workflows are paused");
    assert.match(open, /one code review and one security review.*skip the review and merge it/u);
    const waits = say("pending", "Waits for approval: security-sensitive change, NOT reviewed");
    assert.match(waits, /one code review and one security review/u);
    assert.doesNotMatch(waits, /merge it/u);
    assert.equal(say("success", "Review outcome: pass"), "");
    assert.equal(describeLocalReview(null), "");
  });

  const earlierCommit = (
    state,
    description,
    { at = "2026-12-10T08:00:00Z", by = LANES.id } = {},
  ) => ({
    oid: "c".repeat(40),
    status: { context: { state, description, createdAt: at, creator: { databaseId: by } } },
  });
  const afterEarlier = (commits, history = {}) =>
    report({ ...down, earlier: { commits, ...history }, approvalEnvironment: "merge-approval" });

  for (const [name, state, text] of [
    ["was held", "PENDING", "Waits for a person: see the review"],
    ["waits for approval", "PENDING", "Waits for approval"],
    [
      "waits because a commit before it was held",
      "PENDING",
      `Waits for approval: earlier commit was held, NOT reviewed, ${UNKNOWN}`,
    ],
    ["has the label needs-human", "PENDING", LABEL_HOLD.description],
    ["was rejected", "FAILURE", "Review outcome: rejected"],
  ]) {
    test(`a new commit waits for approval while the AI review is down and the earlier one ${name}`, async () => {
      const decided = await afterEarlier([earlierCommit(state, text)]);
      assert.equal(decided.state, "pending");
      assert.match(
        decided.description,
        /^Waits for approval: earlier commit was held, NOT reviewed/u,
      );
      assert.ok(decided.description.length <= 140);
      assert.equal(decided.approvalEnvironment, "merge-approval");
    });
  }

  for (const [name, state, text, note] of [
    ["was approved", "SUCCESS", "Review outcome: approved", ""],
    ["was not reviewed", "SUCCESS", `NOT reviewed: ${UNKNOWN}`, ""],
    ["failed", "FAILURE", "Review outcome: fail", " The last review failed."],
  ]) {
    test(`a new commit may merge while the AI review is down and the earlier one ${name}`, async () => {
      const { state: decided, description } = await afterEarlier([earlierCommit(state, text)]);
      assert.equal(decided, "success");
      assert.equal(description, `${unreviewed(UNTIL).description}${note}`);
      assert.ok(description.length <= 140);
    });
  }

  test("the newest earlier review counts, and only one of the status App", async () => {
    const held = earlierCommit("PENDING", "Waits for approval");
    const approved = (options) => earlierCommit("SUCCESS", "Review outcome: approved", options);
    const later = { at: "2026-12-10T09:00:00Z" };
    assert.equal((await afterEarlier([held, approved(later)])).state, "success");
    assert.equal((await afterEarlier([held, approved({ ...later, by: 999 })])).state, "pending");
  });

  test("a change waits for approval when its history was rewritten after the last review", async () => {
    const passed = earlierCommit("SUCCESS", "Review outcome: pass");
    const before = { rewrittenAt: "2026-12-10T07:00:00Z" };
    const afterwards = { rewrittenAt: "2026-12-10T08:30:00Z" };
    assert.equal((await afterEarlier([passed], before)).state, "success");
    for (const decided of [
      await afterEarlier([passed], afterwards),
      await afterEarlier([], before),
      await afterEarlier([], { isPartial: true }),
    ]) {
      assert.equal(decided.state, "pending");
      assert.match(
        decided.description,
        /^Waits for approval: history was rewritten, NOT reviewed/u,
      );
    }
    const waits = `Waits for approval: history was rewritten, NOT reviewed, ${UNKNOWN}`;
    const later = { at: "2026-12-10T09:00:00Z" };
    const next = await afterEarlier([earlierCommit("PENDING", waits, later)], afterwards);
    assert.equal(next.state, "pending", "the next commit still waits");
    const approved = earlierCommit("SUCCESS", "Review outcome: approved", later);
    assert.equal((await afterEarlier([approved], afterwards)).state, "success");
  });

  test("replaces an earlier pass while a new review of the commit is down", async () => {
    const statuses = [status(LANES, "success")];
    assert.deepEqual(await report({ ...down, statuses }), unreviewed(UNTIL));
  });

  test("waits for a person while needs-human is set and the AI review is down", async () => {
    assert.deepEqual(await report(labeled(down)), LABEL_HOLD);
    assert.deepEqual(
      await report(labeled({ ...down, comments: sensitive, needsApproval: true })),
      LABEL_HOLD,
    );
    assert.deepEqual(await report(labeled({ noReview: "paused" })), LABEL_HOLD);
  });

  test("starts no merge of an unreviewed change by an armed auto-merge", async () => {
    const pr = pullBy(HUMAN, "feat/change", { auto_merge: { merge_method: "squash" } });
    for (const scenario of [down, { noReview: "paused" }]) {
      const { state, description } = await report({ ...scenario, pr });
      assert.equal(state, "pending");
      assert.match(description, /^NOT reviewed: .*Turn off auto-merge/u);
      assert.ok(description.length <= 140, String(description.length));
    }
    assert.equal((await report({ reviewOutcome: "pass", pr })).state, "success");

    const { description } = await report({ noReview: "paused", pr });
    const statuses = [status(LANES, "pending", CONTEXT, description)];
    const again = await report({ noReview: "paused", statuses });
    assert.equal(again.state, "success", "a re-run after auto-merge is off lets it merge");
  });

  test("keeps a sensitive change waiting while workflows are paused", async () => {
    const description = `Waits for approval: security-sensitive change, NOT reviewed, ${UNKNOWN}`;
    const statuses = [status(LANES, "pending", CONTEXT, description)];
    assert.equal(await report({ noReview: "paused", statuses }), null);
  });

  test("is a success that claims no review while workflows are paused", async () => {
    assert.deepEqual(await report({ noReview: "paused" }), unreviewed("workflows are paused"));
    assert.equal(await report({ noReview: "" }), null);
    const exempt = await report({ ...sync(), noReview: "paused" });
    assert.match(exempt.description, /^No review needed: /u);
  });

  test("lets every change merge while AI reviews are switched off, unless a review blocks", async () => {
    const off = unreviewed("AI reviews are switched off");
    assert.deepEqual(await report({ noReview: "off" }), off);
    const pr = pullBy(HUMAN, "feat/change", { auto_merge: { merge_method: "squash" } });
    assert.deepEqual(await report({ noReview: "off", pr }), off);
    const waits = `Waits for approval: security-sensitive change, NOT reviewed, ${UNKNOWN}`;
    const outage = [status(LANES, "pending", CONTEXT, waits)];
    assert.deepEqual(await report({ noReview: "off", statuses: outage }), off);
    for (const statuses of [[status(LANES, "failure")], [reviewHold], [status(LANES, "success")]]) {
      assert.equal(await report({ noReview: "off", statuses }), null);
    }
    const passed = status(LANES, "success");
    assert.deepEqual(await report({ noReview: "off", statuses: [...outage, passed] }), off);
    const failed = status(LANES, "failure");
    assert.equal(await report({ noReview: "off", statuses: [...outage, failed] }), null);
    assert.deepEqual(await report(labeled({ noReview: "off" })), LABEL_HOLD);
  });

  test("keeps the status of a real review while workflows are paused", async () => {
    assert.equal(await report({ noReview: "paused", statuses: [status(LANES, "success")] }), null);
    const foreign = [status(HUMAN, "failure")];
    assert.equal((await report({ noReview: "paused", statuses: foreign })).state, "success");
  });

  test("does not become a success by an exemption while the security review is down", async () => {
    const statuses = [status(LANES, "pending", CONTEXT, `Waits for the AI review: ${UNKNOWN}`)];
    assert.equal(await report({ ...sync(), statuses }), null);
  });

  for (const [name, scenario] of [
    ["a review that passed before the label", { statuses: [status(LANES, "success")] }],
    ["a review that passes under the label", { reviewOutcome: "pass" }],
    ["no review yet", {}],
    ["a pull request that needs no review", sync()],
  ]) {
    test(`waits for a person while needs-human is set, with ${name}`, async () => {
      assert.deepEqual(await report(labeled(scenario)), LABEL_HOLD);
    });
  }

  test("stays a failure when a review fails under the label", async () => {
    const { state } = await report(labeled({ reviewOutcome: "fail" }));
    assert.equal(state, "failure");
  });

  test("ignores a label that holds nothing", async () => {
    const { state } = await report(labeled({ reviewOutcome: "pass" }, "documentation"));
    assert.equal(state, "success");
  });

  test("is success again after the label is removed from a reviewed commit", async () => {
    const asked = [];
    const hasPassedReview = ({ number }) => asked.push(number) > 0;
    const statuses = [labelHold, reviewHold];
    assert.deepEqual(await report({ statuses, hasPassedReview }), {
      prNumber: NUMBER,
      sha: HEAD,
      state: "success",
      description: "Review outcome: pass",
    });
    assert.deepEqual(asked, [NUMBER]);
  });

  test("is success again after the label is removed from a pull request that needs no review", async () => {
    const { state } = await report({ ...sync(), statuses: [labelHold] });
    assert.equal(state, "success");
  });

  test("follows the review of a sync that deletes a file", async () => {
    const deletion = sync({ filename: MANAGED, status: "removed" });
    const { state } = await report({ ...deletion, reviewOutcome: "fail" });
    assert.equal(state, "failure");
  });

  test("is refused for an unknown review outcome", async () => {
    await assert.rejects(report({ reviewOutcome: "skipped" }), /no state for review outcome/u);
  });

  for (const [name, scenario] of [
    ["a standards sync", sync()],
    [
      "a sync with a failure that someone else wrote",
      { ...sync(), statuses: [status(HUMAN, "failure")] },
    ],
    ["a release", release({ filename: ".claude-plugin/marketplace.json", status: "modified" })],
    ["a Dependabot update that merges without a review", update("minor", "6.1.0")],
  ]) {
    test(`is success without a review for ${name}`, async () => {
      const { state, description } = await report(scenario);
      assert.equal(state, "success");
      assert.match(description, /^No review needed: /u);
    });
  }

  for (const [name, scenario] of [
    ["a person's pull request", {}],
    ["a sync with a commit of someone else", sync(undefined, HUMAN)],
    [
      "a sync that another account opened",
      { ...sync(), pr: pullBy({ ...SYNC, id: 999 }, "chore/standards-sync") },
    ],
    [
      "a sync with a commit that GitHub did not make",
      { ...sync(), commits: [{ ...commitBy(SYNC), committer: { id: SYNC.id } }] },
    ],
    [
      "a sync with an unverified commit",
      {
        ...sync(),
        commits: [
          {
            ...commitBy(SYNC),
            commit: {
              message: "chore: change",
              verification: { verified: false, reason: "unsigned" },
            },
          },
        ],
      },
    ],
    ["a sync whose review failed", { ...sync(), statuses: [status(LANES, "failure")] }],
    ["a sync whose review waits for a person", { ...sync(), statuses: [reviewHold] }],
    [
      "a sync whose review failed before the label was removed",
      { ...sync(), statuses: [labelHold, status(LANES, "failure")] },
    ],
    ["a review hold that gets its label", labeled({ statuses: [reviewHold] })],
    ["a failed review that gets the label", labeled({ statuses: [status(LANES, "failure")] })],
    ["a label removed from a commit without a passed review", { statuses: [labelHold] }],
    [
      "a review hold without its label and with an older pass",
      { statuses: [reviewHold], hasPassedReview: () => true },
    ],
    [
      "a sync whose failed review lies behind 100 statuses of someone else",
      {
        ...sync(),
        statuses: [...Array(100).fill(status(HUMAN, "success")), status(LANES, "failure")],
      },
    ],
    ["a sync that deletes a file", sync({ filename: MANAGED, status: "removed" })],
    ["a sync of an unmanaged file", sync({ filename: "src/app.js", status: "modified" })],
    ["a release that changes code", release({ filename: "src/app.js", status: "modified" })],
    ["a Dependabot update that needs a review", update("major", "7.0.0")],
    [
      "a pull request from a fork",
      {
        reviewOutcome: "pass",
        pr: pullBy(HUMAN, "x", { head: { sha: HEAD, ref: "x", repo: { full_name: "eve/app" } } }),
      },
    ],
    [
      "a pull request against another branch",
      {
        reviewOutcome: "pass",
        pr: pullBy(HUMAN, "x", { base: { ref: "old", repo: { default_branch: "main" } } }),
      },
    ],
    [
      "a commit that is no longer the head",
      {
        reviewOutcome: "pass",
        pr: pullBy(HUMAN, "x", { head: { sha: GROUP, ref: "x", repo: { full_name: REPO } } }),
      },
    ],
  ]) {
    test(`is not written for ${name}`, async () => {
      assert.equal(await report(scenario), null);
    });
  }
});

describe("the approval of a held merge", () => {
  const ENVIRONMENT = "merge-approval";
  const approval = (state, name = ENVIRONMENT, user = HUMAN) => ({
    state,
    user,
    environments: [{ name }],
  });
  const waiting = {
    ...status(LANES, "pending", CONTEXT, "Waits for approval"),
    target_url: `https://github.com/${REPO}/actions/runs/77`,
  };
  const approved = [approval("approved")];
  const answer = (result, approvals, scenario = {}) =>
    report({
      approvalEnvironment: ENVIRONMENT,
      approvalAnswer: { runId: "77", result },
      approvals,
      statuses: [waiting],
      ...scenario,
    });

  test("is asked for a hold", async () => {
    assert.deepEqual(await report({ reviewOutcome: "hold", approvalEnvironment: ENVIRONMENT }), {
      prNumber: NUMBER,
      sha: HEAD,
      state: "pending",
      description: "Waits for approval",
      approvalEnvironment: ENVIRONMENT,
    });
  });

  for (const [name, scenario] of [
    ["a review that passed", { reviewOutcome: "pass" }],
    ["a review that failed", { reviewOutcome: "fail" }],
    ["a hold by label", labeled({ reviewOutcome: "hold" })],
    ["a pass under the label", labeled({ reviewOutcome: "pass" })],
  ]) {
    test(`is not asked for ${name}`, async () => {
      const decided = await report({ ...scenario, approvalEnvironment: ENVIRONMENT });
      assert.equal(decided.approvalEnvironment, undefined);
    });
  }

  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    for (const [history, approvals] of [
      ["approved", approved],
      ["approved by an untrusted account", [approval("approved", ENVIRONMENT, { id: 999 })]],
      ["approved by a trusted bot", [approval("approved", ENVIRONMENT, LANES)]],
      [
        "approved again by an untrusted account after a trusted answer",
        [...approved, approval("approved", ENVIRONMENT, { id: 999 })],
      ],
      ["rejected", [approval("rejected")]],
      ["approved in another environment", [approval("approved", "production")]],
      ["unanswered", []],
    ]) {
      const expected = { "success approved": "success", "failure rejected": "failure" };
      const state = expected[`${result} ${history}`] ?? "refused";
      test(`is ${state} when the job ends as ${result} and the request is ${history}`, async () => {
        const decided = await answer(result, approvals).catch(({ message }) => ({
          state: message.startsWith("No trusted person answered") ? "refused" : message,
        }));
        assert.equal(decided.state, state);
      });
    }
  }

  test("counts for a sensitive change whose security review is down", async () => {
    const description = "Waits for approval: security-sensitive change, NOT reviewed";
    const statuses = [{ ...waiting, description }];
    assert.equal((await answer("success", approved, { statuses })).state, "success");
    const rejected = await answer("failure", [approval("rejected")], { statuses });
    assert.equal(rejected.state, "failure");
  });

  test("does not count for a newer head commit", async () => {
    const pr = pullBy(HUMAN, "x", { head: { sha: GROUP, ref: "x", repo: { full_name: REPO } } });
    assert.equal(await answer("success", approved, { pr }), null);
  });

  for (const [name, newest] of [
    ["a later review of the commit failed", status(LANES, "failure")],
    ["a later review of the commit passed", status(LANES, "success")],
    [
      "another run asks for the approval now",
      { ...waiting, target_url: "https://x/actions/runs/78" },
    ],
  ]) {
    test(`does not count when ${name}`, async () => {
      assert.equal(await answer("success", approved, { statuses: [newest, waiting] }), null);
    });
  }

  test("does not count when the environment lost its reviewer", async () => {
    await assert.rejects(
      answer("success", approved, { environment: { protection_rules: [] } }),
      /No trusted person answered/u,
    );
  });

  test("does not override the label", async () => {
    assert.deepEqual(await answer("success", approved, labeled()), LABEL_HOLD);
  });
});

describe("the status on the commit of a merge group", () => {
  const mergeGroup = { ref: `gh-readonly-queue/main/pr-${NUMBER}-${GROUP}`, sha: GROUP };

  test("repeats the success of the queued head commit", async () => {
    const statuses = [status(HUMAN, "failure"), status(LANES, "success"), status(LANES, "failure")];
    assert.deepEqual(await report({ mergeGroup, statuses }), {
      prNumber: NUMBER,
      sha: GROUP,
      state: "success",
      description: "Review outcome: pass",
    });
  });

  test("carries the text of an unreviewed head commit", async () => {
    const description = "NOT reviewed: AI review is down. Review locally before merging.";
    const statuses = [status(LANES, "success", CONTEXT, description)];
    const carried = await report({ mergeGroup, statuses });
    assert.deepEqual([carried.state, carried.description], ["success", description]);
  });

  test("is a success that claims no review while workflows are paused, unless a review blocks", async () => {
    const paused = { mergeGroup, noReview: "paused" };
    assert.deepEqual(await report(paused), {
      prNumber: NUMBER,
      sha: GROUP,
      state: "success",
      description: "NOT reviewed: workflows are paused. Review locally before merging.",
    });
    for (const scenario of [
      { ...paused, statuses: [status(LANES, "failure")] },
      { ...paused, statuses: [reviewHold] },
      labeled(paused),
    ]) {
      assert.equal((await report(scenario)).state, "failure");
    }
  });

  for (const [name, statuses] of [
    ["has no status", []],
    ["has only the status of another writer", [status(HUMAN, "success")]],
    ["has another status of the App", [status(LANES, "success", "Other")]],
    ["failed after an earlier pass", [status(LANES, "failure"), status(LANES, "success")]],
    ["waits for a person after an earlier pass", [labelHold, status(LANES, "success")]],
  ]) {
    test(`is failure when the queued head commit ${name}`, async () => {
      const { state, sha } = await report({ mergeGroup, statuses });
      assert.deepEqual({ state, sha }, { state: "failure", sha: GROUP });
    });
  }

  test("is failure when the label came after the success", async () => {
    const statuses = [status(LANES, "success")];
    const { state } = await report(labeled({ mergeGroup, statuses }));
    assert.equal(state, "failure");
  });

  test("is refused for a branch that is no merge group", async () => {
    await assert.rejects(
      report({ mergeGroup: { ref: "feat/x", sha: GROUP } }),
      /is not the branch of a merge group/u,
    );
  });
});

describe("activity of a person without write access", () => {
  const OUTSIDE = "security: outside-actor";
  const ENVIRONMENT = "merge-approval";
  const mergeGroup = { ref: `gh-readonly-queue/main/pr-${NUMBER}-${GROUP}`, sha: GROUP };
  const statuses = [status(LANES, "success")];
  const approvedStatus = status(LANES, "success", CONTEXT, "Review outcome: approved");
  const httpError = (code) => Object.assign(new Error(`HTTP ${code}`), { status: code });
  const outside = (scenario) => report(labeled(scenario, OUTSIDE));
  const WAITING = {
    prNumber: NUMBER,
    sha: HEAD,
    state: "pending",
    description: `Waits for approval: label ${OUTSIDE}`,
    approvalEnvironment: ENVIRONMENT,
  };
  const waiting = {
    ...status(LANES, "pending", CONTEXT, WAITING.description),
    target_url: `https://github.com/${REPO}/actions/runs/77`,
  };

  for (const [name, scenario] of [
    ["the review passed", { reviewOutcome: "pass" }],
    ["the AI review is down", { reviewOutcome: "waiting" }],
    ["the pull request needs no review", sync()],
    [
      "only the label held the commit",
      { statuses: [waiting, ...statuses], hasPassedReview: () => true },
    ],
  ]) {
    test(`waits for approval when ${name}`, async () => {
      assert.deepEqual(await outside(scenario), WAITING);
    });
  }

  test("still fails when the review failed", async () => {
    assert.equal((await outside({ reviewOutcome: "fail" })).state, "failure");
  });

  test("may merge after a trusted person approved the commit, and not after a rejection", async () => {
    const answer = (result, state) =>
      outside({
        approvalEnvironment: ENVIRONMENT,
        approvalAnswer: { runId: "77", result },
        approvals: [{ state, user: HUMAN, environments: [{ name: ENVIRONMENT }] }],
        statuses: [waiting],
      });
    assert.equal((await answer("success", "approved")).state, "success");
    assert.equal((await answer("failure", "rejected")).state, "failure");
  });

  test("does not leave the merge queue before the approval", async () => {
    const queued = (own) => outside({ mergeGroup, statuses: [own] });
    const refused = await queued(...statuses);
    assert.deepEqual(refused, {
      prNumber: NUMBER,
      sha: GROUP,
      state: "failure",
      description: refused.description,
    });
    assert.equal((await queued(approvedStatus)).state, "success");
  });

  for (const environment of [httpError(403), httpError(500), new Error("no answer"), {}]) {
    test(`stays pending when the environment answers ${environment.message ?? "no reviewer"}`, async () => {
      for (const scenario of [{ reviewOutcome: "pass" }, { mergeGroup, statuses }]) {
        const decided = await outside({ ...scenario, environment });
        assert.equal(decided.state, "pending");
        assert.equal(decided.approvalEnvironment, undefined);
      }
    });
  }

  test("changes nothing in a repository without the environment", async () => {
    for (const scenario of [{ reviewOutcome: "pass" }, { mergeGroup, statuses }]) {
      const decided = await outside({ ...scenario, environment: httpError(404) });
      assert.equal(decided.state, "success");
    }
  });

  test("may merge while reviews are switched off or paused", async () => {
    for (const noReview of ["off", "paused"]) {
      for (const scenario of [{ statuses: [waiting] }, { mergeGroup, statuses }, { mergeGroup }]) {
        assert.equal((await outside({ ...scenario, noReview })).state, "success");
      }
    }
  });
});

test("an answer that is not recorded gives a warning, a missing review does not", () => {
  assert.match(describeReport(null, true), /^::warning::The answer was not recorded/u);
  assert.equal(describeReport(null, false), "No review status to report");
});
