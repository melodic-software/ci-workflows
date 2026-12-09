"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { MAX_API_FILES, listChangedFiles } = require("./detect.cjs");

function createFakeCore() {
  const outputs = {};
  const warnings = [];
  return {
    outputs,
    warnings,
    core: {
      setOutput: (key, value) => {
        outputs[key] = value;
      },
      warning: (message) => warnings.push(message),
    },
  };
}

const CONTEXT = {
  repo: { owner: "melodic-software", repo: "ci-workflows" },
  payload: { pull_request: { number: 99 } },
};

test("listChangedFiles writes current and previous filenames for renamed files", async () => {
  const tempDir = makeTemporaryDirectory("detect-changes-");
  const { core, outputs, warnings } = createFakeCore();
  const seenParams = [];
  const github = {
    rest: { pulls: { listFiles: Symbol("listFiles") } },
    async paginate(endpoint, params) {
      seenParams.push({ endpoint, params });
      return [
        { filename: "src/new-name.js", previous_filename: "src/old-name.js" },
        { filename: "README.md" },
      ];
    },
  };
  await listChangedFiles({
    github,
    context: CONTEXT,
    core,
    env: { RUNNER_TEMP: tempDir },
  });
  assert.equal(warnings.length, 0);
  assert.equal(outputs.failed, "false");
  assert.equal(outputs.path, path.join(tempDir, "change-detection-files.txt"));
  assert.equal(
    fs.readFileSync(outputs.path, "utf8"),
    "src/new-name.js\nsrc/old-name.js\nREADME.md\n",
  );
  assert.deepEqual(seenParams[0].params, {
    owner: "melodic-software",
    repo: "ci-workflows",
    pull_number: 99,
    per_page: 100,
  });
});

test("listChangedFiles fails open when PR file listing hits the 3,000-file API cap", async () => {
  const tempDir = makeTemporaryDirectory("detect-changes-cap-");
  const { core, outputs, warnings } = createFakeCore();
  const github = {
    rest: { pulls: { listFiles: Symbol("listFiles") } },
    async paginate() {
      return Array.from({ length: MAX_API_FILES }, (_, index) => ({
        filename: `file-${index}.txt`,
      }));
    },
  };
  await listChangedFiles({
    github,
    context: CONTEXT,
    core,
    env: { RUNNER_TEMP: tempDir },
  });
  assert.equal(outputs.failed, "true");
  assert.equal(outputs.path, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /3,000-file API cap/u);
  assert.equal(
    fs.existsSync(path.join(tempDir, "change-detection-files.txt")),
    false,
  );
});

test("listChangedFiles fails open with warning when GitHub API throws", async () => {
  const tempDir = makeTemporaryDirectory("detect-changes-err-");
  const { core, outputs, warnings } = createFakeCore();
  const github = {
    rest: { pulls: { listFiles: Symbol("listFiles") } },
    async paginate() {
      throw new Error("secondary rate limit");
    },
  };
  await listChangedFiles({
    github,
    context: CONTEXT,
    core,
    env: { RUNNER_TEMP: tempDir },
  });
  assert.equal(outputs.failed, "true");
  assert.equal(outputs.path, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not list PR files: secondary rate limit/u);
});
