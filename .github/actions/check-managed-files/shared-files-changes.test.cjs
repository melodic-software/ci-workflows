"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { sharedFilesProblem } = require("./shared-files-changes.cjs");

const OWNER = "https://github.com/melodic-software";
const COMMIT_LENGTH = 40;
const OLD = "a".repeat(COMMIT_LENGTH);
const NEW = "1".repeat(COMMIT_LENGTH);
const WRAPPER = "shared-files.mjs";
const home = (name) => ({
  repository: `${OWNER}/${name}`,
  commit: OLD,
  to: `vendor/${name}`,
  paths: ["one", "two"],
});
const BASE = JSON.stringify({
  tool: { repository: `${OWNER}/standards`, commit: OLD, path: "fetch.mjs" },
  homes: [home("ci-workflows"), home("tools"), home("other")],
});

function change(edit, modifiedWrapper) {
  const head = JSON.parse(BASE);
  edit(head);
  return sharedFilesProblem(BASE, JSON.stringify(head), modifiedWrapper);
}

test("all three allowed repositories can move beside an unchanged outside home", () => {
  const result = change(({ tool, homes }) => {
    tool.commit = NEW;
    homes[0].commit = NEW;
    homes[1].commit = NEW;
  }, WRAPPER);
  assert.equal(result, null);
});

test("key order and whitespace have no bearing on parsed equality", () => {
  const { tool, homes } = JSON.parse(BASE);
  const reordered = JSON.stringify({ homes, tool }, null, 2);
  assert.equal(sharedFilesProblem(BASE, reordered), null);
});

for (const [name, edit] of [
  ["tool path", ({ tool }) => Object.assign(tool, { path: "new" })],
  ["repository", ({ homes }) => Object.assign(homes[0], { repository: homes[1].repository })],
  ["destination", ({ homes }) => Object.assign(homes[0], { to: "elsewhere" })],
  ["path order", ({ homes }) => homes[0].paths.reverse()],
  ["digest", ({ homes }) => Object.assign(homes[0], { digest: "added" })],
  ["added home", ({ homes }) => homes.push(home("extra"))],
  ["removed home", ({ homes }) => homes.pop()],
  ["home order", ({ homes }) => homes.reverse()],
  ["root commit", (list) => Object.assign(list, { commit: NEW })],
  ["nested commit", ({ tool }) => Object.assign(tool, { extra: { commit: NEW } })],
]) {
  test(`the sync refuses a non-commit edit (${name})`, () => {
    assert.match(change(edit), /only .*commit/u);
  });
}

const { tool: _, ...WITHOUT_TOOL } = JSON.parse(BASE);

test("a list without a tool can move its homes only", () => {
  const base = JSON.stringify(WITHOUT_TOOL);
  const moved = JSON.parse(base);
  moved.homes[0].commit = NEW;
  assert.equal(sharedFilesProblem(base, JSON.stringify(moved)), null);
  assert.match(sharedFilesProblem(base, JSON.stringify(moved), WRAPPER), /tool\.commit/u);
  moved.homes[1].commit = "short";
  assert.match(sharedFilesProblem(base, JSON.stringify(moved)), /homes\[1\].*40 hex/u);
});

test("the sync can neither add nor remove the tool", () => {
  const without = JSON.stringify(WITHOUT_TOOL);
  assert.match(sharedFilesProblem(without, BASE), /only .*commit/u);
  assert.match(sharedFilesProblem(BASE, without), /only .*commit/u);
});

test("malformed JSON on either side and missing or malformed entries are refused", () => {
  for (const invalid of ["{", "null", "{}", '{"tool":{},"homes":{}}', '{"tool":null,"homes":[]}']) {
    assert.match(sharedFilesProblem(invalid, BASE), /merge base/u);
    assert.match(sharedFilesProblem(BASE, invalid), /head/u);
  }
  assert.match(
    change(({ homes }) => homes.push(null)),
    /head/u,
  );
});

test("every head commit must be a full hexadecimal string", () => {
  for (const commit of [
    undefined,
    null,
    [NEW],
    NEW.slice(1),
    `${NEW}0`,
    "z".repeat(COMMIT_LENGTH),
  ]) {
    const toolProblem = change(({ tool }) => Object.assign(tool, { commit }));
    const homeProblem = change(({ homes }) => Object.assign(homes[1], { commit }));
    assert.match(toolProblem, /tool.*40 hex/u);
    assert.match(homeProblem, /homes\[1\].*40 hex/u);
  }
  const invalid = BASE.replace(OLD, "short");
  assert.match(sharedFilesProblem(invalid, invalid), /tool.*40 hex/u);
});

test("the allowlist applies to each changed home and tool by exact repository address", () => {
  for (const repository of [
    home("other").repository,
    `${OWNER}/tools.git`,
    `${OWNER}/tools/extra`,
    "file:///repo",
  ]) {
    const list = JSON.parse(BASE);
    for (const source of [list.tool, list.homes[2]]) {
      source.repository = repository;
      const base = JSON.stringify(list);
      source.commit = NEW;
      assert.match(sharedFilesProblem(base, JSON.stringify(list)), /allowlist/u);
    }
  }
});

test("a home update cannot accompany a wrapper edit without a tool update", () => {
  const problem = change(({ homes }) => Object.assign(homes[0], { commit: NEW }), WRAPPER);
  assert.match(problem, /tool\.commit/u);
});
