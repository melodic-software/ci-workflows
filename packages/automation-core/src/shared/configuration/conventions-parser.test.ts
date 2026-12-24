import assert from "node:assert/strict";
import test from "node:test";

import { compileAutomationSchema } from "#shared/runtime/automation-schema.fixture.ts";

import { loadConfig, parseAutomationConfig, parseConventionsConfig } from "./index.ts";

const validate = compileAutomationSchema();

const FULL_CONVENTIONS = {
  home: "config",
  standardsRepository: "melodic-software/standards",
  sourceControl: {
    subjectPattern: "^(feat|fix): .+",
    prTitlePattern: "^(feat|fix)(\\(.+\\))?!?: .+",
    worktreeRegenerableFolders: ["node_modules", "dist"],
    contentScanExempt: ["fixtures/sample.txt"],
    workspaceEnvironmentDown: true,
  },
  commentPolicy: {
    posture: "necessary",
    lint: "block",
    keepList: "docs/comment-keep.txt",
    classCMaxLines: 3,
    docScope: "public",
    docMaxLines: 12,
    allow: ["TODO"],
    exclude: ["generated/**"],
    keepOpening: ["Copyright"],
  },
  ecosystems: {
    node: { version: "24" },
    python: { tool: "uv" },
  },
} as const;

test("omitted conventions stays undefined so future delta-only extends never clobbers defaults", () => {
  const config = loadConfig({ schemaVersion: 1 });
  assert.equal("conventions" in config, false);
  const rejections: { path: string; message: string; code: string }[] = [];
  assert.equal(parseConventionsConfig(undefined, rejections), undefined);
  assert.deepEqual(rejections, []);
});

test("full conventions block parses losslessly and passes automation.schema.json", () => {
  const raw = { schemaVersion: 1, conventions: FULL_CONVENTIONS };
  assert.equal(validate(raw), true, JSON.stringify(validate.errors));
  const outcome = parseAutomationConfig({ raw });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.config.conventions, FULL_CONVENTIONS);
  assert.equal(Object.isFrozen(outcome.config.conventions), true);
  assert.equal(Object.isFrozen(outcome.config.conventions?.sourceControl), true);
  assert.equal(Object.isFrozen(outcome.config.conventions?.commentPolicy), true);
  assert.equal(Object.isFrozen(outcome.config.conventions?.ecosystems), true);
});

test("home takes a safe repo-relative directory path and nothing else", () => {
  const verdictsOn = (home: string) => {
    const raw = { schemaVersion: 1, conventions: { home } };
    return [validate(raw), parseAutomationConfig({ raw }).ok];
  };
  for (const valid of ["config", "docs/conventions", ".config/conventions", "cfg/sub-dir_1.v2"]) {
    assert.deepEqual(verdictsOn(valid), [true, true], valid);
  }
  for (const invalid of [
    "",
    " ",
    "/abs",
    "config/",
    "../x",
    "a/../b",
    "./config",
    ".",
    "..",
    "a//b",
    "a b",
    "a\\b",
  ]) {
    assert.deepEqual(verdictsOn(invalid), [false, false], invalid);
  }
});

test("standardsRepository takes one repository, none or false, and nothing else", () => {
  const verdictsOn = (standardsRepository: string) => {
    const raw = { schemaVersion: 1, conventions: { standardsRepository } };
    return [validate(raw), parseAutomationConfig({ raw }).ok];
  };
  for (const named of ["acme/standards", "none", "false"]) {
    assert.deepEqual(verdictsOn(named), [true, true], named);
  }
  for (const other of [
    "acme",
    "off",
    "a/b/c",
    "https://github.com/acme/standards",
    "acme/rules ",
  ]) {
    assert.deepEqual(verdictsOn(other), [false, false], other);
  }
});

test("partial conventions block keeps only specified fields and preserves raw regex whitespace", () => {
  const raw = {
    schemaVersion: 1,
    conventions: {
      sourceControl: {
        subjectPattern: "^feat: ",
      },
    },
  };
  assert.equal(validate(raw), true, JSON.stringify(validate.errors));
  const config = loadConfig(raw);
  assert.deepEqual(config.conventions, {
    sourceControl: { subjectPattern: "^feat: " },
  });
  assert.equal("home" in (config.conventions ?? {}), false);
  assert.equal("standardsRepository" in (config.conventions ?? {}), false);
  assert.equal("commentPolicy" in (config.conventions ?? {}), false);
  assert.equal("prTitlePattern" in (config.conventions?.sourceControl ?? {}), false);
});

const INVALID_CASES: readonly (readonly [string, unknown, string])[] = [
  ["non-object conventions", true, "conventions"],
  ["unknown top-level conventions key", { unknownKey: "x" }, "conventions.unknownKey"],
  ["parent-traversal home", { home: "../config" }, "conventions.home"],
  ["absolute home", { home: "/etc/config" }, "conventions.home"],
  ["blank standardsRepository", { standardsRepository: " " }, "conventions.standardsRepository"],
  ["non-object sourceControl", { sourceControl: [] }, "conventions.sourceControl"],
  [
    "unknown sourceControl key",
    { sourceControl: { extra: true } },
    "conventions.sourceControl.extra",
  ],
  [
    "empty subjectPattern",
    { sourceControl: { subjectPattern: "" } },
    "conventions.sourceControl.subjectPattern",
  ],
  [
    "duplicate worktreeRegenerableFolders",
    { sourceControl: { worktreeRegenerableFolders: ["dist", "dist"] } },
    "conventions.sourceControl.worktreeRegenerableFolders[1]",
  ],
  [
    "blank contentScanExempt item",
    { sourceControl: { contentScanExempt: [" "] } },
    "conventions.sourceControl.contentScanExempt[0]",
  ],
  [
    "non-boolean workspaceEnvironmentDown",
    { sourceControl: { workspaceEnvironmentDown: "true" } },
    "conventions.sourceControl.workspaceEnvironmentDown",
  ],
  ["non-object commentPolicy", { commentPolicy: "none" }, "conventions.commentPolicy"],
  ["unknown commentPolicy key", { commentPolicy: { extra: 1 } }, "conventions.commentPolicy.extra"],
  [
    "invalid commentPolicy posture",
    { commentPolicy: { posture: "strict" } },
    "conventions.commentPolicy.posture",
  ],
  [
    "invalid commentPolicy lint",
    { commentPolicy: { lint: "warn" } },
    "conventions.commentPolicy.lint",
  ],
  [
    "invalid commentPolicy docScope",
    { commentPolicy: { docScope: "internal" } },
    "conventions.commentPolicy.docScope",
  ],
  [
    "zero classCMaxLines",
    { commentPolicy: { classCMaxLines: 0 } },
    "conventions.commentPolicy.classCMaxLines",
  ],
  [
    "negative docMaxLines",
    { commentPolicy: { docMaxLines: -2 } },
    "conventions.commentPolicy.docMaxLines",
  ],
  [
    "duplicate commentPolicy exclude",
    { commentPolicy: { exclude: ["a", "a"] } },
    "conventions.commentPolicy.exclude[1]",
  ],
  ["non-object ecosystems", { ecosystems: [] }, "conventions.ecosystems"],
  ["non-object ecosystem entry", { ecosystems: { node: "24" } }, "conventions.ecosystems.node"],
];

for (const [label, conventions, expectedPath] of INVALID_CASES) {
  test(`schema and parser both reject ${label}`, () => {
    const raw = { schemaVersion: 1, conventions };
    assert.equal(validate(raw), false, `${label}: schema should reject`);
    const outcome = parseAutomationConfig({ raw });
    assert.equal(outcome.ok, false, `${label}: parser should reject`);
    assert.deepEqual(
      outcome.rejections.map((r) => r.path),
      [expectedPath],
    );
  });
}
