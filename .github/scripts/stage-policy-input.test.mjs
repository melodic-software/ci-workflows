import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import workflowYaml from "#scripts/workflow-yaml";

import { readStagedTruncationFlags, stagePolicyInputFile } from "./stage-policy-input.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("readStagedTruncationFlags returns the flags that stagePolicyInputFile staged, and counts anything else as truncated", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-truncation-"));
  try {
    const contextDir = path.join(tmpDir, "context");
    const metaFile = path.join(tmpDir, "meta.json");
    const riskFile = path.join(tmpDir, "risk.json");
    const flagsAfter = (meta, risk) => {
      fs.writeFileSync(metaFile, JSON.stringify(meta));
      fs.writeFileSync(riskFile, JSON.stringify(risk));
      stagePolicyInputFile({ CONTEXT_DIR: contextDir, META_FILE: metaFile, RISK_FILE: riskFile });
      return { ...readStagedTruncationFlags(contextDir) };
    };
    const none = { filesTruncated: false, commitsTruncated: false };
    const all = { filesTruncated: true, commitsTruncated: true };
    assert.deepEqual(readStagedTruncationFlags(""), all);
    assert.deepEqual(readStagedTruncationFlags(contextDir), all);
    assert.deepEqual(flagsAfter({}, { files: [] }), none);
    assert.deepEqual(flagsAfter({}, { files: [], filesTruncated: true }), {
      ...none,
      filesTruncated: true,
    });
    assert.deepEqual(flagsAfter({ commitsTruncated: true }, { files: [] }), {
      ...none,
      commitsTruncated: true,
    });
    assert.deepEqual(flagsAfter({}, {}), { ...none, filesTruncated: true });
    fs.writeFileSync(path.join(contextDir, "policy-input.json"), "{");
    assert.deepEqual(readStagedTruncationFlags(contextDir), all);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("the incremental review step reads the policy input that an earlier step staged", () => {
  const readYaml = (file) =>
    workflowYaml.parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, ".github", file), "utf8"));
  const collect = readYaml("actions/collect-pr-review-context/action.yml").runs.steps.find(
    (step) => step.with?.script === "stage-workflow-payload:owner-threat-model",
  );
  const resolve = readYaml("actions/resolve-incremental-review/action.yml").runs.steps.find(
    (step) => step.with?.operation === "pr-review:resolve-incremental-state",
  );
  assert.ok(collect.env.META_FILE && collect.env.RISK_FILE, "both sources of the flags are passed");
  assert.equal(collect.env.EVENT_BASE_REF, `\${{ github.event.pull_request.base.ref }}`);
  assert.equal(collect.env.EVENT_BASE_SHA, `\${{ github.event.pull_request.base.sha }}`);
  assert.equal(collect.env.HEAD_SHA, `\${{ inputs.head-sha }}`);
  assert.equal(collect.env.DEFAULT_BRANCH, `\${{ github.event.repository.default_branch }}`);
  assert.equal(resolve.env.CONTEXT_DIR, collect.env.CONTEXT_DIR);
  assert.equal("FILES_TRUNCATED" in resolve.env || "COMMITS_TRUNCATED" in resolve.env, false);
  const { steps } = readYaml("workflows/_resolve-pr-context.yml").jobs["resolve-pr-context"];
  const indexOf = (name) => steps.findIndex((step) => step.uses === `$/.github/actions/${name}`);
  assert.ok(indexOf("collect-pr-review-context") >= 0);
  assert.ok(indexOf("collect-pr-review-context") < indexOf("resolve-incremental-review"));
});
