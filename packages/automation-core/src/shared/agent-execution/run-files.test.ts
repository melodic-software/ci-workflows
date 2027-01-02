import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { makeInvocation } from "./pipeline.fixture.ts";
import {
  describePreflightCheck,
  loadPromptText,
  PREFLIGHT_CHECK_INSTRUCTION,
} from "./run-files.ts";

test("describePreflightCheck returns the canonical instruction only when exportPatchOnSuccess is true", () => {
  assert.equal(describePreflightCheck(), "");
  assert.equal(describePreflightCheck(false), "");
  assert.equal(describePreflightCheck(true), `\n\n${PREFLIGHT_CHECK_INSTRUCTION}\n`);
});

test("loadPromptText appends the preflight instruction only on patch-exporting runs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-files-preflight-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const promptPath = path.join(dir, "task.md");
  fs.writeFileSync(promptPath, "# Task\n\nFix the bug.\n", "utf8");
  const invocation = makeInvocation(dir, { promptPath });

  const withoutPatch = loadPromptText({ invocation, exportPatchOnSuccess: false });
  assert.equal(withoutPatch, "# Task\n\nFix the bug.\n");

  const withPatch = loadPromptText({ invocation, exportPatchOnSuccess: true });
  assert.equal(withPatch, `# Task\n\nFix the bug.\n\n\n${PREFLIGHT_CHECK_INSTRUCTION}\n`);

  const omitted = loadPromptText({ invocation, promptText: "Inline prompt." });
  assert.equal(omitted, "Inline prompt.");
});
