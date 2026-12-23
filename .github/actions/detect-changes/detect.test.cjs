"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const {
  MAX_API_FILES,
  MAX_COMPARE_FILES,
  listChangedFiles,
} = require("./detect.cjs");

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

const TARGET_BRANCH = "refs/heads/main";
const ENTRY_AHEAD = "a".repeat(40);
const MERGE_GROUP_HEAD = "b".repeat(40);
const MERGE_GROUP_CONTEXT = {
  eventName: "merge_group",
  repo: { owner: "melodic-software", repo: "ci-workflows" },
  payload: {
    merge_group: {
      base_ref: TARGET_BRANCH,
      base_sha: ENTRY_AHEAD,
      head_sha: MERGE_GROUP_HEAD,
    },
  },
};

test("listChangedFiles uses compareCommitsWithBasehead on merge_group and includes previous_filename", async () => {
  const tempDir = makeTemporaryDirectory("detect-changes-mg-");
  const { core, outputs, warnings } = createFakeCore();
  const seenCompareParams = [];
  let paginateCalled = false;
  const github = {
    rest: {
      pulls: { listFiles: Symbol("listFiles") },
      repos: {
        async compareCommitsWithBasehead(params) {
          seenCompareParams.push(params);
          return {
            data: {
              files: [
                {
                  filename: "src/new-name.js",
                  previous_filename: "src/old-name.js",
                },
                { filename: "docs/guide.md" },
              ],
            },
          };
        },
      },
    },
    async paginate() {
      paginateCalled = true;
      return [];
    },
  };
  await listChangedFiles({
    github,
    context: MERGE_GROUP_CONTEXT,
    core,
    env: { RUNNER_TEMP: tempDir },
  });
  assert.equal(paginateCalled, false);
  assert.equal(warnings.length, 0);
  assert.equal(outputs.failed, "false");
  assert.equal(outputs.path, path.join(tempDir, "change-detection-files.txt"));
  assert.equal(
    fs.readFileSync(outputs.path, "utf8"),
    "src/new-name.js\nsrc/old-name.js\ndocs/guide.md\n",
  );
  assert.deepEqual(seenCompareParams, [
    {
      owner: "melodic-software",
      repo: "ci-workflows",
      basehead: `${TARGET_BRANCH}...${MERGE_GROUP_HEAD}`,
    },
  ]);
});

test("listChangedFiles lists only docs files on a docs-only merge_group diff", async () => {
  const tempDir = makeTemporaryDirectory("detect-changes-mg-docs-");
  const { core, outputs, warnings } = createFakeCore();
  const github = {
    rest: {
      repos: {
        async compareCommitsWithBasehead() {
          return { data: { files: [{ filename: "README.md" }] } };
        },
      },
    },
  };
  await listChangedFiles({
    github,
    context: MERGE_GROUP_CONTEXT,
    core,
    env: { RUNNER_TEMP: tempDir },
  });
  assert.equal(warnings.length, 0);
  assert.equal(outputs.failed, "false");
  assert.equal(fs.readFileSync(outputs.path, "utf8"), "README.md\n");
});

test("listChangedFiles fails open on merge_group when compare API hits the 300-file truncation cap", async () => {
  const tempDir = makeTemporaryDirectory("detect-changes-mg-cap-");
  const { core, outputs, warnings } = createFakeCore();
  assert.equal(MAX_COMPARE_FILES, 300);
  const github = {
    rest: {
      repos: {
        async compareCommitsWithBasehead() {
          return {
            data: {
              files: Array.from({ length: MAX_COMPARE_FILES }, (_, index) => ({
                filename: `file-${index}.txt`,
              })),
            },
          };
        },
      },
    },
  };
  await listChangedFiles({
    github,
    context: MERGE_GROUP_CONTEXT,
    core,
    env: { RUNNER_TEMP: tempDir },
  });
  assert.equal(outputs.failed, "true");
  assert.equal(outputs.path, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /300-file/u);
  assert.equal(
    fs.existsSync(path.join(tempDir, "change-detection-files.txt")),
    false,
  );
});

test("listChangedFiles fails open on merge_group when base_ref or head_sha is missing", async () => {
  for (const mergeGroup of [
    undefined,
    { base_sha: ENTRY_AHEAD, head_sha: MERGE_GROUP_HEAD },
    { base_ref: TARGET_BRANCH, base_sha: ENTRY_AHEAD, head_sha: "" },
  ]) {
    const tempDir = makeTemporaryDirectory("detect-changes-mg-missing-");
    const { core, outputs, warnings } = createFakeCore();
    let apiCalled = false;
    const github = {
      rest: {
        repos: {
          async compareCommitsWithBasehead() {
            apiCalled = true;
            return { data: { files: [] } };
          },
        },
      },
    };
    await listChangedFiles({
      github,
      context: {
        eventName: "merge_group",
        repo: { owner: "melodic-software", repo: "ci-workflows" },
        payload: { merge_group: mergeGroup },
      },
      core,
      env: { RUNNER_TEMP: tempDir },
    });
    assert.equal(apiCalled, false);
    assert.equal(outputs.failed, "true");
    assert.equal(outputs.path, undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /missing base_ref or head_sha/iu);
  }
});

test("listChangedFiles fails open on merge_group when compareCommitsWithBasehead throws", async () => {
  const tempDir = makeTemporaryDirectory("detect-changes-mg-err-");
  const { core, outputs, warnings } = createFakeCore();
  const github = {
    rest: {
      repos: {
        async compareCommitsWithBasehead() {
          throw new Error("API timeout");
        },
      },
    },
  };
  await listChangedFiles({
    github,
    context: MERGE_GROUP_CONTEXT,
    core,
    env: { RUNNER_TEMP: tempDir },
  });
  assert.equal(outputs.failed, "true");
  assert.equal(outputs.path, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Could not list merge group files: API timeout/u);
});

test("listChangedFiles fails open on merge_group when the comparison has no file listing", async () => {
  const tempDir = makeTemporaryDirectory("detect-changes-mg-none-");
  const { core, outputs, warnings } = createFakeCore();
  await listChangedFiles({
    github: {
      rest: { repos: { compareCommitsWithBasehead: async () => ({}) } },
    },
    context: MERGE_GROUP_CONTEXT,
    core,
    env: { RUNNER_TEMP: tempDir },
  });
  assert.deepEqual(outputs, { failed: "true" });
  assert.deepEqual(warnings, [
    "Merge group comparison returned no file listing; treating every filter group as relevant.",
  ]);
});

function compareApi(comparisons) {
  return {
    rest: {
      repos: {
        async compareCommitsWithBasehead({ basehead }) {
          const data = comparisons[basehead.split("...")[0]];
          if (!data) throw new Error("Not Found");
          return { data };
        },
      },
    },
  };
}

async function listQueueEntry(comparisons) {
  const { core, outputs, warnings } = createFakeCore();
  await listChangedFiles({
    github: compareApi(comparisons),
    context: MERGE_GROUP_CONTEXT,
    core,
    env: { RUNNER_TEMP: makeTemporaryDirectory("detect-changes-queue-") },
  });
  const listing = outputs.path && fs.readFileSync(outputs.path, "utf8");
  return { listing, outputs, warnings };
}

test("a queue entry lists the files of every entry ahead of it that is not on the target branch", async () => {
  const { listing } = await listQueueEntry({
    [TARGET_BRANCH]: {
      status: "ahead",
      files: [{ filename: "src/broken.js" }, { filename: "README.md" }],
    },
    [ENTRY_AHEAD]: { status: "ahead", files: [{ filename: "README.md" }] },
  });
  assert.equal(listing, "src/broken.js\nREADME.md\n");
});

test("a queue entry whose target branch moved elsewhere still lists its whole group", async () => {
  const { listing } = await listQueueEntry({
    [TARGET_BRANCH]: {
      status: "diverged",
      files: [{ filename: "src/broken.js" }],
    },
  });
  assert.equal(listing, "src/broken.js\n");
});

test("a queue entry that is already on the target branch lists its own files", async () => {
  for (const status of ["identical", "behind"]) {
    const { listing } = await listQueueEntry({
      [TARGET_BRANCH]: { status, files: [] },
      [ENTRY_AHEAD]: { status: "ahead", files: [{ filename: "README.md" }] },
    });
    assert.equal(listing, "README.md\n");
  }
});

test("a queue entry on the target branch without a readable entry ahead fails open", async () => {
  const { outputs, warnings } = await listQueueEntry({
    [TARGET_BRANCH]: { status: "identical", files: [] },
  });
  assert.deepEqual(outputs, { failed: "true" });
  assert.match(warnings[0], /Not Found/u);
});
