"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  isTrustedAccount,
  readTrustedList,
} = require("../actions/check-trusted-trigger/trusted-actors.mjs");
const { LANES_BOT, LISTED_PERSON, STANDARDS_DIR } = require("./trusted-list-fixture.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

test("a member or a listed account is trusted, and no other account", () => {
  const { ids, humans } = readTrustedList({ STANDARDS_DIR }, assert.fail);
  for (const [association, id, anyone, people] of [
    ["OWNER", 99, true, true],
    ["MEMBER", 99, true, true],
    ["CONTRIBUTOR", LISTED_PERSON.databaseId, true, true],
    [undefined, LANES_BOT.databaseId, true, false],
    ["COLLABORATOR", 99, false, false],
    ["CONTRIBUTOR", 99, false, false],
    ["NONE", 99, false, false],
    [undefined, undefined, false, false],
    [undefined, String(LISTED_PERSON.databaseId), false, false],
  ]) {
    const account = { id, association };
    const label = JSON.stringify(account);
    assert.equal(isTrustedAccount(account, ids), anyone, label);
    assert.equal(isTrustedAccount(account, humans), people, label);
  }
});

test("without a readable list only members are trusted, with a warning", () => {
  const warnings = [];
  const { ids } = readTrustedList({}, (message) => warnings.push(message));
  assert.equal(isTrustedAccount({ id: 99, association: "MEMBER" }, ids), true);
  assert.equal(isTrustedAccount({ id: LISTED_PERSON.databaseId }, ids), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^Trusted accounts could not be read: /u);
});

test("every step that decides who is trusted gets the list", () => {
  const LIST_READERS = new Set([
    "admission:fetch-state",
    "investigation:stage-context",
    "pr-review:fetch-metadata",
    "stage-workflow-payload:unblock-stage-context",
    "work-triage:stage-context",
    "work:fetch-queue",
    "work:stage-context",
  ]);
  const found = new Set();
  const root = path.join(__dirname, "..");
  const files = [
    ...fs.readdirSync(path.join(root, "workflows")).map((f) => `workflows/${f}`),
    ...fs.readdirSync(path.join(root, "actions")).map((name) => `actions/${name}/action.yml`),
  ].filter((file) => file.endsWith(".yml") && fs.existsSync(path.join(root, file)));
  for (const file of files) {
    const document = parseWorkflow(fs.readFileSync(path.join(root, file), "utf8"));
    const jobs = document.runs ? [document.runs] : Object.values(document.jobs);
    for (const { steps = [] } of jobs) {
      const flatSteps = steps.flatMap((step) => step.parallel ?? [step]);
      for (const [index, step] of flatSteps.entries()) {
        const reader = step.with?.operation ?? step.with?.script;
        if (!LIST_READERS.has(reader)) continue;
        found.add(reader);
        const download = flatSteps
          .slice(0, index)
          .find(({ uses }) => uses === "$/.github/actions/download-standards");
        assert.ok(download, `${file}: ${reader}`);
        assert.equal(
          step.env.STANDARDS_DIR,
          `\${{ steps.${download.id}.outputs.path }}`,
          `${file}: ${reader}`,
        );
      }
    }
  }
  assert.deepEqual(found, LIST_READERS);
});
