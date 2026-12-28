"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const API_SHA = "a".repeat(40);
const HEAD_SHA = "c".repeat(40);
const OTHER_SHA = "d".repeat(40);

async function resolveBase(meta, env) {
  const { resolveTrustedPrBaseSha } = await import("./stage-pr-payloads.mjs");
  const tmpDir = makeTemporaryDirectory("trusted-pr-base-");
  const metaFile = path.join(tmpDir, "pr-meta.json");
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  return resolveTrustedPrBaseSha({
    META_FILE: metaFile,
    DEFAULT_BRANCH: "main",
    HEAD_SHA,
    ...env,
  });
}

test("trusted PR base resolves a workflow_dispatch from the API metadata", async () => {
  assert.equal(await resolveBase({ baseRef: "main", baseSha: API_SHA }, {}), API_SHA);
});

test("trusted PR base keeps pull_request event values when they agree with the API", async () => {
  assert.equal(
    await resolveBase(
      { baseRef: "main", baseSha: API_SHA },
      { EVENT_BASE_REF: "main", EVENT_BASE_SHA: API_SHA },
    ),
    API_SHA,
  );
});

test("trusted PR base refuses disagreement, a non-default base, a bad SHA, or the head commit", async () => {
  for (const [meta, env] of [
    [{ baseRef: "main", baseSha: API_SHA }, { EVENT_BASE_REF: "feature/x" }],
    [{ baseRef: "main", baseSha: API_SHA }, { EVENT_BASE_SHA: OTHER_SHA }],
    [{ baseRef: "feature/x", baseSha: API_SHA }, {}],
    [{ baseRef: "main", baseSha: "" }, {}],
    [{ baseRef: "main", baseSha: "main" }, {}],
    [{ baseRef: "main", baseSha: HEAD_SHA }, {}],
    [{ baseRef: "main", baseSha: API_SHA }, { DEFAULT_BRANCH: "" }],
  ]) {
    assert.equal(await resolveBase(meta, env), "", JSON.stringify({ meta, env }));
  }
});

test("trusted PR base needs PR metadata", async () => {
  const { resolveTrustedPrBaseSha } = await import("./stage-pr-payloads.mjs");
  assert.equal(resolveTrustedPrBaseSha({ DEFAULT_BRANCH: "main", HEAD_SHA }), "");
});
