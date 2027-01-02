import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, test } from "node:test";

import { checkApprovingReview, requestApprovingReview } from "./approving-review-request.mjs";

const require = createRequire(import.meta.url);
const { LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");

const HEAD = "a".repeat(40);

async function run(operation, { pull = {}, reviews = [], refusal, env = {} } = {}) {
  const outputs = {};
  const warnings = [];
  const requested = [];
  const listReviews = {};
  await operation({
    github: {
      paginate: async (route) => (route === listReviews ? reviews : assert.fail("other list")),
      rest: {
        pulls: {
          listReviews,
          get: async () => ({ data: { user: { type: "Bot" }, labels: [], ...pull } }),
          requestReviewers: async ({ pull_number: number, reviewers }) => {
            if (refusal) throw refusal;
            requested.push({ number, reviewers });
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "app" } },
    core: {
      setOutput: (name, value) => {
        outputs[name] = value;
      },
      warning: (message) => warnings.push(message),
    },
    env: { PR_NUMBER: "9", HEAD_SHA: HEAD, STANDARDS_DIR, ...env },
  });
  return { outputs, warnings, requested };
}

test("only a pull request by an app without the label needs-human waits for an approving review", async () => {
  const waits = async (pull) => (await run(checkApprovingReview, { pull })).outputs;
  assert.deepEqual(await waits({}), { "approving-review": "true" });
  assert.deepEqual(await waits({ user: { type: "User" } }), {});
  assert.deepEqual(await waits({ labels: [{ name: "needs-human" }] }), {});
});

describe("the review request for a hold", () => {
  const verdict = (state, more = {}) => ({
    state,
    commit_id: HEAD,
    user: { id: LISTED_PERSON.databaseId },
    ...more,
  });
  const ofOwner = [{ number: 9, reviewers: [LISTED_PERSON.login] }];

  for (const [name, reviews, expected] of [
    ["goes to the trusted people and no app", [], ofOwner],
    [
      "is made again for a new commit",
      [verdict("APPROVED", { commit_id: "b".repeat(40) })],
      ofOwner,
    ],
    [
      "is made when only somebody else approved",
      [verdict("APPROVED", { user: { id: 999 } })],
      ofOwner,
    ],
    ["is left out when the approval moved to this commit", [verdict("APPROVED")], []],
    ["is left out after a request for changes", [verdict("CHANGES_REQUESTED")], []],
  ]) {
    test(name, async () => {
      const { requested, warnings } = await run(requestApprovingReview, { reviews });
      assert.deepEqual({ requested, warnings }, { requested: expected, warnings: [] });
    });
  }

  test("only warns when it fails", async () => {
    for (const scenario of [{ refusal: new Error("HTTP 422") }, { env: { STANDARDS_DIR: "" } }]) {
      const { warnings } = await run(requestApprovingReview, scenario);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /stays on hold\. Fix: request the review by hand/u);
    }
  });
});
