"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const zlib = require("node:zlib");

const NAME = "automation-simplify-checkpoint";
const loadReader = async () =>
  (await import("./automation-simplify-checkpoint.mjs")).readLatestSimplifyCheckpoint;

function artifactsNewestFirst(count, isExpired) {
  return Array.from({ length: count }, (_, index) => {
    const id = count - index;
    return {
      id,
      name: NAME,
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

test(`${NAME}: finds the newest trusted checkpoint even when it is not in the first page`, async () => {
  const found = await lookUp(
    await loadReader(),
    artifactsNewestFirst(350, (id) => id > 200),
  );
  assert.deepEqual(found, { pages: [1, 2], downloaded: [200], messages: [] });
});

test(`${NAME}: stops when the list ends, and says so at the page limit`, async () => {
  const read = await loadReader();
  const short = await lookUp(
    read,
    artifactsNewestFirst(150, () => true),
  );
  assert.deepEqual(short, { pages: [1, 2], downloaded: [], messages: [] });

  const long = await lookUp(
    read,
    artifactsNewestFirst(1100, () => true),
  );
  assert.equal(long.pages.length, 10);
  assert.deepEqual(long.downloaded, []);
  assert.deepEqual(long.messages, [`No trusted ${NAME} artifact in the first 10 pages`]);
});

function buildZip(files) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const { name, text = "", method = 8, size, cut = 0 } of files) {
    const data = method === 8 ? zlib.deflateRawSync(text) : Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(data.length + cut, 20);
    entry.writeUInt32LE(size ?? text.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    directory.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...directory, end]);
}

test("readLatestTrustedArtifactJson reads the first JSON file of the artifact", async () => {
  const { readLatestTrustedArtifactJson } = await import("./automation-simplify-checkpoint.mjs");
  const read = (data) =>
    readLatestTrustedArtifactJson({
      github: {
        rest: {
          actions: {
            listArtifactsForRepo: async () => ({
              data: { artifacts: artifactsNewestFirst(1, () => false) },
            }),
            downloadArtifact: async () => ({ data }),
          },
        },
      },
      context: { repo: { owner: "acme", repo: "demo" } },
      artifactName: NAME,
    });
  const json = { name: "a.json", text: '{"a":1}' };
  const folder = { name: "dir/", method: 0 };
  const note = { name: "note.txt", text: "note" };
  for (const [what, data, expected] of [
    ["a parsed object", { b: 2 }, { b: 2 }],
    ["plain JSON text", '{"b":2}', { b: 2 }],
    ["a deflated file after others", buildZip([folder, note, json]), { a: 1 }],
    ["a stored file", buildZip([{ ...json, method: 0 }]), { a: 1 }],
    ["a view of its bytes", new Uint8Array(buildZip([json])), { a: 1 }],
    [
      "the first file when none is named .json",
      buildZip([folder, { ...json, name: "a" }]),
      { a: 1 },
    ],
    ["only a folder", buildZip([folder]), null],
    ["no bytes", Buffer.alloc(0), null],
    ["bytes that are no archive", Buffer.alloc(64), null],
    ["a file that is too large", buildZip([{ ...json, size: 65_537 }]), null],
    ["a file that ends early", buildZip([{ ...json, cut: 500 }]), null],
    ["an unknown compression", buildZip([{ ...json, method: 12 }]), null],
  ]) {
    assert.deepEqual(await read(data), expected, what);
  }
});

test("collectPendingBatchCommits counts back to the last run", async () => {
  const { collectPendingBatchCommits } = await import("./automation-simplify-checkpoint.mjs");
  const commit = (id, message, day) => ({
    sha: id.repeat(40),
    commit: { message, author: { date: `2026-12-${day}T00:00:00Z` } },
  });
  const commits = [
    commit("a", "feat: a\n\nbody", 12),
    commit("b", "fix: b", 11),
    commit("c", "chore(simplify): c", 10),
  ];
  const collect = (checkpoint) =>
    collectPendingBatchCommits({
      github: { rest: { repos: { listCommits: async () => ({ data: commits }) } } },
      repo: { owner: "acme", repo: "demo" },
      baseBranch: "main",
      checkpoint,
      withRetry: (read) => read(),
    });
  const pending = {
    headSha: "a".repeat(40),
    contextCommits: [
      { sha: "a".repeat(40), title: "feat: a" },
      { sha: "b".repeat(40), title: "fix: b" },
    ],
    totalPendingCount: 2,
    lastTimestampIso: "2026-12-10T00:00:00Z",
    oldestPendingTimestampIso: "2026-12-11T00:00:00Z",
  };
  assert.deepEqual(await collect(null), pending);
  const checkpoint = { headSha: "b".repeat(40), recordedAt: "2026-12-11T09:00:00Z" };
  assert.deepEqual(await collect({ ...checkpoint, status: "failed" }), pending);
  assert.deepEqual(await collect({ ...checkpoint, status: "clean" }), {
    headSha: "a".repeat(40),
    contextCommits: pending.contextCommits.slice(0, 1),
    totalPendingCount: 1,
    lastTimestampIso: "2026-12-11T09:00:00Z",
    oldestPendingTimestampIso: "2026-12-12T00:00:00Z",
  });
});
