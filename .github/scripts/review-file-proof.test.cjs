"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { reviewFileOf } = require("./review-file-fixtures.cjs");

async function refusalOf(settings, identity) {
  const { passFileRefusal } = await import(
    pathToFileURL(path.resolve(__dirname, "../actions/_review-verdict/pass-file.mjs")).href
  );
  return passFileRefusal(await reviewFileOf(settings, identity), {
    repository: "acme/app",
    run: { id: 5001, run_attempt: 1 },
    prNumber: 7,
    headSha: "a".repeat(40),
    baseRef: "main",
  });
}

const DOCS_ONLY = { SEC_SKIP: "true", SEC_SKIP_REASON: "docs-only-low-risk" };

test("the review file of two passing reviews, or of a docs-only change, is proof", async () => {
  assert.equal(await refusalOf({}), "");
  assert.equal(await refusalOf(DOCS_ONLY), "");
});

test("the review file of a run with a review switched off is no proof", async () => {
  assert.match(await refusalOf({ CODE_EN: "false" }), /code review .*'skip'/u);
  assert.match(await refusalOf({ SEC_EN: "false" }), /security review .*'skip'/u);
  assert.match(await refusalOf({ ...DOCS_ONLY, SEC_EN: "false" }), /security review .*'skip'/u);
});

test("the review file of a run that does not know the unseen files is no proof", async () => {
  assert.match(
    await refusalOf({}, { unseenFiles: null }),
    /does not say which files no reviewer was shown in full/u,
  );
});

test("an unknown base branch is not recorded as main", async () => {
  assert.match(await refusalOf({}, { baseRef: "" }), /base_ref '' instead/u);
});
