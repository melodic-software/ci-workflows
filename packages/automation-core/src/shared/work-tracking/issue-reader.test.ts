import assert from "node:assert/strict";
import { test } from "node:test";

import { normalizeGitHubIssueSnapshot } from "./issue-reader.ts";

test("an issue without an identifier or a title is refused", () => {
  assert.throws(() => normalizeGitHubIssueSnapshot([]), /must be an object/);
  assert.throws(() => normalizeGitHubIssueSnapshot({ title: "T" }), /requires id or number/);
  assert.throws(
    () => normalizeGitHubIssueSnapshot({ id: null, number: null, title: "T" }),
    /requires id or number/,
  );
  for (const title of [undefined, 5, "  "]) {
    assert.throws(() => normalizeGitHubIssueSnapshot({ number: 1, title }), /requires title/);
  }
});

test("an issue with only an identifier gets defaults", () => {
  assert.deepEqual(normalizeGitHubIssueSnapshot({ id: "A-1", number: 1.5, title: " T " }), {
    id: "A-1",
    provider: "github-issues",
    title: "T",
    body: "",
    state: "open",
    authorLogin: "unknown",
    labels: [],
    url: "work-item://A-1",
  });
});

test("dates, type and address come from the payload before the fallbacks", () => {
  const issue = { number: 7, title: "T", state: "CLOSED" };
  const context = { owner: "o", repo: "r", provider: "other" };
  const read = (more: object) => normalizeGitHubIssueSnapshot({ ...issue, ...more }, context);
  assert.deepEqual(read({}), {
    id: "7",
    provider: "other",
    number: 7,
    title: "T",
    body: "",
    state: "closed",
    authorLogin: "unknown",
    labels: [],
    url: "https://github.com/o/r/issues/7",
  });
  assert.equal(read({ html_url: "h", url: "u" }).url, "h");
  assert.equal(read({ type: { name: " Bug " } }).issueTypeName, "Bug");
  assert.equal(read({ issueTypeName: " Task ", type: { name: "Bug" } }).issueTypeName, "Task");
  assert.equal(read({ issueTypeName: " ", type: { name: " " } }).issueTypeName, undefined);
  assert.equal(read({ created_at: "a", createdAt: "b" }).createdAt, "a");
  assert.equal(read({ createdAt: "b", updatedAt: "c" }).createdAt, "b");
  assert.equal(read({ createdAt: "b", updatedAt: "c" }).updatedAt, "c");
  assert.equal(read({ created_at: null, createdAt: "b" }).createdAt, undefined);
});
