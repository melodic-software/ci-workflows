"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(__dirname, relPath)).href);
}

test("stage-workflow-payload stages the base owner threat model into every review context dir", async () => {
  const { stageWorkflowPayload } = await loadEsm("stage-workflow-payload.mjs");
  const tmpDir = makeTemporaryDirectory("owner-threat-model-");
  const contextDir = path.join(tmpDir, "pr-context");
  const partitionsDir = path.join(tmpDir, "pr-partitions");
  const fallback = "No owner threat model is defined on the base branch.\n";
  const stage = (source) => {
    fs.rmSync(contextDir, { recursive: true, force: true });
    fs.rmSync(partitionsDir, { recursive: true, force: true });
    fs.mkdirSync(contextDir);
    fs.mkdirSync(partitionsDir);
    stageWorkflowPayload("owner-threat-model", {
      OWNER_THREAT_MODEL_FILE: source,
      CONTEXT_DIR: contextDir,
      PARTITIONS_OUT_DIR: partitionsDir,
    });
    return [contextDir, partitionsDir].map((dir) =>
      fs.readFileSync(path.join(dir, "owner-threat-model.md"), "utf8"),
    );
  };

  const model = path.join(tmpDir, "owner-threat-model.md");
  fs.writeFileSync(model, "# Owner threat model\nPin holds are friction.\n");
  assert.deepEqual(stage(model), [
    "# Owner threat model\nPin holds are friction.\n",
    "# Owner threat model\nPin holds are friction.\n",
  ]);

  assert.deepEqual(stage(path.join(tmpDir, "absent.md")), [fallback, fallback]);

  const link = path.join(tmpDir, "linked.md");
  fs.symlinkSync(model, link);
  assert.deepEqual(stage(link), [fallback, fallback]);

  fs.rmSync(partitionsDir, { recursive: true, force: true });
  stageWorkflowPayload("owner-threat-model", {
    OWNER_THREAT_MODEL_FILE: model,
    CONTEXT_DIR: contextDir,
    PARTITIONS_OUT_DIR: partitionsDir,
  });
  assert.equal(fs.existsSync(partitionsDir), false);
});
