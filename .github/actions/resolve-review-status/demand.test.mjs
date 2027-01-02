import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { APPROVAL_DEMANDS, formatApprovalDemand } from "#automation-core/code-hosting";

import {
  CONTEXT,
  GROUP,
  HEAD,
  HUMAN,
  LANES,
  labelHold,
  NUMBER,
  report,
  reviewHold,
  status,
  sync,
} from "./report-fixture.mjs";
import { describeDemand } from "./resolve.mjs";

describe("the demand that a person approves", () => {
  const ENVIRONMENT = "merge-approval";
  const AT = "2026-12-10T08:00:00Z";
  const LATER = "2026-12-10T09:00:00Z";
  const down = (code) => Object.assign(new Error(`HTTP ${code}`), { status: code });
  const demandBy = (source = "outside-actor", user = LANES, at = AT) => ({
    user,
    created_at: at,
    body: formatApprovalDemand(source, ENVIRONMENT),
  });
  const answered = (name, at = LATER) => ({
    ...status(
      LANES,
      name === "approved" ? "success" : "failure",
      CONTEXT,
      `Review outcome: ${name}`,
    ),
    created_at: at,
  });
  const WHY = APPROVAL_DEMANDS["outside-actor"];
  const ASKED = {
    prNumber: NUMBER,
    sha: HEAD,
    state: "pending",
    description: `Waits for approval: ${WHY}`,
    demand: WHY,
    approvalEnvironment: ENVIRONMENT,
  };
  const asked = (scenario) => report({ comments: [demandBy()], ...scenario });

  for (const [source, reason] of Object.entries(APPROVAL_DEMANDS)) {
    test(`keeps a passed review pending and says why: ${source}`, async () => {
      const decided = await asked({ comments: [demandBy(source)], reviewOutcome: "pass" });
      assert.deepEqual(decided, {
        ...ASKED,
        description: `Waits for approval: ${reason}`,
        demand: reason,
      });
      assert.ok(`Waits for approval: NOT reviewed. ${reason}`.length <= 140);
      assert.ok(`No approval of this commit: ${reason}`.length <= 140);
      assert.match(describeDemand(decided), /^\*\*A person must approve commit a{7}\.\*\*/u);
      assert.ok(describeDemand(decided).includes(reason));
    });
  }

  const demandHold = status(LANES, "pending", CONTEXT, ASKED.description);
  for (const [name, scenario] of [
    ["a second review that passes", { reviewOutcome: "pass", statuses: [demandHold] }],
    ["a status that is reported again", { statuses: [status(LANES, "success")] }],
    ["a pull request that needs no review", sync()],
    ["a repeated report of such a pull request", { ...sync(), statuses: [demandHold] }],
    [
      "a passed review whose label was removed",
      { statuses: [labelHold], hasPassedReview: () => true },
    ],
    [
      "an approval before the demand",
      { reviewOutcome: "pass", statuses: [answered("approved", AT)] },
    ],
    [
      "a rejection after an approval",
      { reviewOutcome: "pass", statuses: [answered("rejected"), answered("approved")] },
    ],
    [
      "an approval text of another writer",
      { reviewOutcome: "pass", statuses: [{ ...answered("approved"), creator: HUMAN }] },
    ],
  ]) {
    test(`is never a success without the approval: ${name}`, async () => {
      assert.deepEqual(await asked(scenario), ASKED);
    });
  }

  test("is asked on a new commit, whose statuses hold no approval", async () => {
    const earlier = {
      commits: [
        {
          oid: GROUP,
          status: {
            context: {
              state: "SUCCESS",
              description: "Review outcome: approved",
              createdAt: LATER,
              creator: { databaseId: LANES.id },
            },
          },
        },
      ],
    };
    assert.deepEqual(await asked({ reviewOutcome: "pass", earlier }), ASKED);
  });

  test("tells the approver that nobody reviewed the change", async () => {
    const decided = await asked({ reviewOutcome: "waiting" });
    assert.deepEqual(decided, {
      ...ASKED,
      description: `Waits for approval: NOT reviewed. ${WHY}`,
    });
  });

  test("ends with the approval of a trusted person, also for a later review", async () => {
    const approval = (user) => ({ state: "approved", user, environments: [{ name: ENVIRONMENT }] });
    const waiting = { ...demandHold, target_url: "https://x/actions/runs/77" };
    const answer = {
      approvalEnvironment: ENVIRONMENT,
      approvalAnswer: { runId: "77", result: "success" },
      statuses: [waiting],
    };
    const approved = await asked({ ...answer, approvals: [approval(HUMAN)] });
    assert.deepEqual(
      [approved.state, approved.description],
      ["success", "Review outcome: approved"],
    );
    for (const user of [LANES, { id: 999, login: "author", type: "User" }]) {
      await assert.rejects(asked({ ...answer, approvals: [approval(user)] }), /No trusted person/u);
    }
    const statuses = [answered("approved"), demandHold];
    assert.equal((await asked({ reviewOutcome: "pass", statuses })).state, "success");
    assert.equal(await asked({ statuses }), null);
  });

  test("changes no failure and no hold of the review", async () => {
    assert.equal((await asked({ reviewOutcome: "fail" })).state, "failure");
    const held = await asked({ reviewOutcome: "hold", approvalEnvironment: ENVIRONMENT });
    assert.equal(held.description, "Waits for approval");
    for (const statuses of [
      [demandHold, status(LANES, "failure")],
      [demandHold, reviewHold],
    ]) {
      assert.equal(await asked({ statuses }), null);
      assert.equal(await asked({ statuses, noReview: "paused" }), null);
    }
  });

  test("is pending when the demand cannot be read", async () => {
    for (const scenario of [
      { comments: down(500) },
      { comments: down(403), environment: down(500) },
      { comments: [], changed: { edits: null } },
    ]) {
      const decided = await report({ ...scenario, reviewOutcome: "pass" });
      assert.equal(decided.state, "pending");
      assert.match(decided.description, /^It could not be read/u);
      assert.equal(decided.approvalEnvironment, undefined);
    }
  });

  test("asks nobody in an environment without a reviewer, and stays pending", async () => {
    const decided = await asked({ reviewOutcome: "pass", environment: {} });
    assert.deepEqual([decided.state, decided.approvalEnvironment], ["pending", undefined]);
    assert.match(describeDemand(decided), /no required reviewer/u);
  });

  test("nothing changes in a repository without the environment", async () => {
    const edits = [{ author: bot(LANES), editor: person(999), lastEditedAt: AT }];
    for (const scenario of [
      { comments: [] },
      { comments: down(500) },
      { comments: [], changed: { edits } },
    ]) {
      const decided = await report({ ...scenario, environment: down(404), reviewOutcome: "pass" });
      assert.deepEqual([decided.state, decided.description], ["success", "Review outcome: pass"]);
    }
  });

  test("is not made by the comment of a person", async () => {
    const comments = [demandBy("outside-actor", HUMAN)];
    assert.equal((await report({ comments, reviewOutcome: "pass" })).state, "success");
  });

  const bot = ({ login }) => ({ __typename: "Bot", login: login.replace("[bot]", "") });
  const person = (databaseId) => ({ __typename: "User", login: "x", databaseId });
  for (const [name, by, state] of [
    ["somebody who is not trusted", person(999), "pending"],
    ["a deleted account", null, "pending"],
    ["a trusted person", person(HUMAN.id), "success"],
    ["the automation itself", bot(LANES), "success"],
  ]) {
    test(`is ${state} when ${name} changed or deleted a comment of the automation`, async () => {
      const edits = [{ author: bot(LANES), editor: by, lastEditedAt: AT }];
      const deletions = [{ deletedCommentAuthor: bot(LANES), actor: by, createdAt: AT }];
      for (const changed of [{ edits }, { deletions }]) {
        const decided = await report({ comments: [], changed, reviewOutcome: "pass" });
        assert.equal(decided.state, state);
      }
    });
  }

  test("a comment that nobody edited, and a deleted comment of a person, ask nobody", async () => {
    const edits = [{ author: bot(LANES), editor: null, lastEditedAt: null }];
    const deletions = [{ deletedCommentAuthor: person(5), actor: person(999), createdAt: AT }];
    const decided = await report({
      comments: [],
      changed: { edits, deletions },
      reviewOutcome: "pass",
    });
    assert.equal(decided.state, "success");
  });

  test("holds nothing while reviews are off or paused, and holds again afterwards", async () => {
    for (const noReview of ["off", "paused"]) {
      for (const statuses of [[], [demandHold]]) {
        assert.equal((await asked({ noReview, statuses })).state, "success");
      }
      const statuses = [demandHold, status(LANES, "success")];
      assert.equal((await asked({ noReview, statuses })).description, "Review outcome: pass");
    }
    const unreviewed = status(LANES, "success", CONTEXT, "NOT reviewed: workflows are paused.");
    assert.equal((await asked({ statuses: [unreviewed] })).state, "pending");
  });

  test("keeps a queued commit out of the main branch", async () => {
    const mergeGroup = { ref: `gh-readonly-queue/main/pr-${NUMBER}-${GROUP}`, sha: GROUP };
    const passed = status(LANES, "success");
    const refused = await asked({ mergeGroup, statuses: [passed] });
    assert.deepEqual(refused, {
      prNumber: NUMBER,
      sha: GROUP,
      state: "failure",
      description: `No approval of this commit: ${WHY}`,
    });
    const unread = await report({ mergeGroup, statuses: [passed], comments: down(500) });
    assert.equal(unread.state, "pending");
    const approved = await asked({ mergeGroup, statuses: [answered("approved"), passed] });
    assert.equal(approved.state, "success");
    const off = await asked({ mergeGroup, statuses: [passed], noReview: "off" });
    assert.equal(off.state, "success");
  });
});
