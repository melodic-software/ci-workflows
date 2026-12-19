import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { normalizeBaseBranch } from "./base-ref.mjs";

const SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "base-ref.mjs",
);

test("normalizeBaseBranch accepts pull_request branch names and merge_group refs", () => {
  assert.equal(normalizeBaseBranch("main"), "main");
  assert.equal(normalizeBaseBranch("refs/heads/main"), "main");
  assert.equal(normalizeBaseBranch("origin/x"), "origin/x");
  assert.equal(normalizeBaseBranch(""), "");
});

test("normalizeBaseBranch rejects refs that are not branches", () => {
  assert.throws(() => normalizeBaseBranch("refs/tags/v1"), /refs\/tags\/v1/u);
  assert.throws(() => normalizeBaseBranch("refs/pull/1/head"), /refs\/pull/u);
});

test("the merge_group base ref is normalized to the branch the fetch and checker steps share", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-base-ref-"));
  const output = path.join(dir, "output");
  try {
    fs.writeFileSync(output, "");
    execFileSync(process.execPath, [SCRIPT], {
      env: {
        ...process.env,
        BASE_REF: "refs/heads/main",
        GITHUB_OUTPUT: output,
      },
      stdio: "ignore",
    });
    assert.equal(fs.readFileSync(output, "utf8"), "branch=main\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
