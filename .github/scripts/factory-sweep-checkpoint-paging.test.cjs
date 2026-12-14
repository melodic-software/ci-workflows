"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  SWEEP_CHECKPOINT_ARTIFACT_NAME,
  readLatestSweepCheckpoint,
} = require("./factory-sweep-ops.cjs");

function artifactsNewestFirst(count, isExpired) {
  return Array.from({ length: count }, (_, index) => {
    const id = count - index;
    return {
      id,
      name: SWEEP_CHECKPOINT_ARTIFACT_NAME,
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

async function lookUp(artifacts) {
  const pages = [];
  const downloaded = [];
  await readLatestSweepCheckpoint({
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
    core: {
      info: (message) => assert.fail(`lookup failed: ${message}`),
    },
  });
  return { pages, downloaded };
}

test("the sweep reads the newest trusted checkpoint even when it is not in the first page", async () => {
  const { pages, downloaded } = await lookUp(
    artifactsNewestFirst(350, (id) => id > 200),
  );
  assert.deepEqual(downloaded, [200]);
  assert.deepEqual(pages, [1, 2]);
});

test("the checkpoint lookup stops when the list ends or at ten pages", async () => {
  const short = await lookUp(artifactsNewestFirst(150, () => true));
  assert.deepEqual(short, { pages: [1, 2], downloaded: [] });

  const long = await lookUp(artifactsNewestFirst(1100, () => true));
  assert.equal(long.pages.length, 10);
  assert.deepEqual(long.downloaded, []);
});
