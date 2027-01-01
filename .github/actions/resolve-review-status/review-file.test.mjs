import assert from "node:assert/strict";
import { test } from "node:test";

import { REVIEW_STATUS_CONTEXT } from "#automation-core/code-hosting";

import { POLICY } from "./exemption.mjs";
import { createReviewFileReader } from "./review-file.mjs";

const read = (names, { runAttempt = 2, expired = false } = {}) => {
  const artifacts = names.map((name, index) => ({ id: index, name, expired }));
  const gh = {
    rest: (route) => {
      assert.equal(route, "repos/acme/app/actions/runs/77/artifacts?per_page=100");
      return [{ artifacts }];
    },
    fetchArtifactFile: (repository, id, member) =>
      JSON.stringify({ found: artifacts[id].name, repository, member }),
  };
  return createReviewFileReader({ gh, repository: "acme/app", runId: 77, runAttempt })(9).found;
};

test("the newest attempt of this run counts, whatever the result of its review", () => {
  const first = "automation-review-state-9-77-1";
  const second = "automation-review-nonpass-state-9-77-2";
  assert.equal(read([first, second]), second);
  assert.equal(read([first]), first);
  assert.equal(read([second], { runAttempt: 1 }), undefined, "a later attempt");
});

test("a file of another pull request, an expired file and no file count as nothing", () => {
  assert.equal(read(["automation-review-state-8-77-2"]), undefined);
  assert.equal(read(["automation-review-state-9-77-2"], { expired: true }), undefined);
  assert.equal(read([]), undefined);
});

test("the policy of the ruleset and the readers name the same commit status", () => {
  assert.equal(POLICY.context, REVIEW_STATUS_CONTEXT);
});
