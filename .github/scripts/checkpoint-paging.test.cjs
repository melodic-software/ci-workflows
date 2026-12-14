"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  SWEEP_CHECKPOINT_ARTIFACT_NAME,
  readLatestSweepCheckpoint,
} = require("./factory-sweep-ops.cjs");

const LOOKUPS = [
  {
    name: SWEEP_CHECKPOINT_ARTIFACT_NAME,
    load: async () => readLatestSweepCheckpoint,
  },
  {
    name: "automation-simplify-checkpoint",
    load: async () =>
      (await import("./automation-simplify-checkpoint.mjs"))
        .readLatestSimplifyCheckpoint,
  },
];

function artifactsNewestFirst(name, count, isExpired) {
  return Array.from({ length: count }, (_, index) => {
    const id = count - index;
    return {
      id,
      name,
      expired: isExpired(id),
      created_at: new Date(Date.UTC(2026, 11, 1) + id * 60_000).toISOString(),
      workflow_run: {
        repository_id: 9001,
        head_repository_id: 9001,
        head_branch: "main",
      },
    };
  });
}

async function lookUp(read, artifacts) {
  const pages = [];
  const downloaded = [];
  const messages = [];
  await read({
    github: {
      rest: {
        actions: {
          listArtifactsForRepo: async ({ per_page, page = 1 }) => {
            pages.push(page);
            const start = (page - 1) * per_page;
            return {
              data: { artifacts: artifacts.slice(start, start + per_page) },
            };
          },
          downloadArtifact: async ({ artifact_id }) => {
            downloaded.push(artifact_id);
            return { data: null };
          },
        },
      },
    },
    context: { repo: { owner: "acme", repo: "demo" } },
    core: { info: (message) => messages.push(message) },
  });
  return { pages, downloaded, messages };
}

for (const { name, load } of LOOKUPS) {
  test(`${name}: finds the newest trusted checkpoint even when it is not in the first page`, async () => {
    const found = await lookUp(
      await load(),
      artifactsNewestFirst(name, 350, (id) => id > 200),
    );
    assert.deepEqual(found, { pages: [1, 2], downloaded: [200], messages: [] });
  });

  test(`${name}: stops when the list ends, and says so at the page limit`, async () => {
    const read = await load();
    const short = await lookUp(
      read,
      artifactsNewestFirst(name, 150, () => true),
    );
    assert.deepEqual(short, { pages: [1, 2], downloaded: [], messages: [] });

    const long = await lookUp(
      read,
      artifactsNewestFirst(name, 1100, () => true),
    );
    assert.equal(long.pages.length, 10);
    assert.deepEqual(long.downloaded, []);
    assert.deepEqual(long.messages, [
      `No trusted ${name} artifact in the first 10 pages`,
    ]);
  });
}
