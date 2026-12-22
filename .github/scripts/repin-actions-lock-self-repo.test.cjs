"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const {
  lockChanges,
  WORKFLOW,
  CI,
  OLD,
  NEW,
  SETUP,
  renderLock,
  actionFile,
  simulatedApi,
  COMMITTED,
  UPSTREAM,
  GITHUB_ENV,
  advance,
} = require("./repin-actions-lock-fixtures.cjs");

function compare(
  t,
  after,
  before = renderLock(COMMITTED),
  options = [],
  api = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-changes-self-repo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["before", "after"].map((name) => path.join(dir, name));
  fs.writeFileSync(files[0], before);
  fs.writeFileSync(files[1], after);
  const apiLog = path.join(dir, "api.log");
  const result = spawnSync(
    process.execPath,
    [lockChanges, ...options, ...files, "melodic-software/ci-workflows"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ...GITHUB_ENV,
        ...simulatedApi(dir, apiLog, api),
      },
    },
  );
  return {
    ...result,
    api: fs.readFileSync(apiLog, "utf8").split("\n").filter(Boolean),
  };
}

function writeTree(root, files) {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
}

test("lock-changes follows nested $/ self-repo composites in remote actions and normalizes sub-action paths", (t) => {
  const cacheSha = "d".repeat(40);
  const cachePin = `actions/cache@${cacheSha}`;
  const uvSha = "e".repeat(40);
  const uvPin = `astral-sh/setup-uv@${uvSha}`;
  const root = makeTemporaryDirectory("lock-changes-remote-self-repo-");
  writeTree(root, {
    [WORKFLOW]: [
      "jobs:",
      "  check:",
      "    steps:",
      "      - uses: melodic-software/ci-workflows/.github/actions/check-jsonschema@main",
      "",
    ].join("\n"),
  });

  const before = renderLock(COMMITTED);
  const after = renderLock({
    ...COMMITTED,
    dependencies: {
      ...COMMITTED.dependencies,
      [CI]: { commit: NEW, uses: [cachePin, uvPin] },
      [cachePin]: { commit: cacheSha },
      [uvPin]: { commit: uvSha },
    },
  });
  const actionFiles = (extra = {}) => ({
    actionFiles: {
      "melodic-software/ci-workflows/.github/actions/check-jsonschema":
        actionFile(["$/.github/actions/setup-uv", "$/.github/actions/cache"]),
      "melodic-software/ci-workflows/.github/actions/setup-uv": actionFile([
        "$/.github/actions/setup-uv-inner/",
      ]),
      "melodic-software/ci-workflows/.github/actions/setup-uv-inner":
        actionFile([uvPin]),
      "melodic-software/ci-workflows/.github/actions/cache": actionFile([
        `actions/cache/restore@${cacheSha}`,
        `actions/cache/save@${cacheSha}`,
      ]),
      ...extra,
    },
  });

  const accepted = compare(t, after, before, ["--root", root], actionFiles());
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.deepEqual(accepted.api, [
    `https://api.github.com/repos/melodic-software/ci-workflows/contents/.github/actions/check-jsonschema/action.yml?ref=${NEW}`,
    `https://api.github.com/repos/melodic-software/ci-workflows/contents/.github/actions/setup-uv/action.yml?ref=${NEW}`,
    `https://api.github.com/repos/melodic-software/ci-workflows/contents/.github/actions/cache/action.yml?ref=${NEW}`,
    `https://api.github.com/repos/melodic-software/ci-workflows/contents/.github/actions/setup-uv-inner/action.yml?ref=${NEW}`,
  ]);

  const undeclared = compare(
    t,
    after,
    before,
    ["--root", root],
    actionFiles({
      "melodic-software/ci-workflows/.github/actions/setup-uv-inner":
        actionFile([]),
    }),
  );
  assert.equal(undeclared.status, 1, undeclared.stderr);
  assert.equal(
    undeclared.stdout,
    `${CI}: its uses are not what its action file declares at that commit\n`,
  );
});

test("lock-changes follows $/ self-repo composites in target workflows and ignores unsafe or invalid $/ forms", (t) => {
  const pinned = `other/action@${"c".repeat(40)}`;
  const root = makeTemporaryDirectory("lock-changes-target-self-repo-");
  writeTree(root, {
    [WORKFLOW]: [
      "jobs:",
      "  a:",
      "    steps:",
      "      - uses: $/.github/actions/wrapper",
      "      - uses: $/.github/workflows/reusable.yml",
      "      - uses: $/../../outside",
      "      - uses: $/.github/actions/invalid@main",
      "",
    ].join("\n"),
    ".github/actions/wrapper/action.yml": actionFile([
      "$/.github/actions/inner/",
    ]),
    ".github/actions/inner/action.yml": actionFile([
      "melodic-software/ci-workflows/.github/actions/outer@main",
    ]),
  });

  const before = renderLock({
    ...COMMITTED,
    dependencies: { ...COMMITTED.dependencies, [CI]: { commit: OLD } },
  });
  const after = renderLock({
    ...COMMITTED,
    dependencies: {
      ...COMMITTED.dependencies,
      [CI]: { commit: NEW, uses: [SETUP, pinned] },
      [pinned]: { commit: "c".repeat(40) },
    },
  });
  const result = compare(t, after, before, ["--root", root], {
    actionFiles: {
      "melodic-software/ci-workflows/.github/actions/outer": actionFile([
        "$/.github/actions/mid",
        "$/.github/actions/invalid@main",
        "$/../../evil/repo",
        "$/.github/./actions/dot",
        "$/.github/workflows/reusable.yml",
        "./workspace-local",
      ]),
      "melodic-software/ci-workflows/.github/actions/mid": actionFile([
        "$/.github/actions/outer",
        SETUP,
        pinned,
      ]),
    },
  });

  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.api, [
    `https://api.github.com/repos/melodic-software/ci-workflows/contents/.github/actions/outer/action.yml?ref=${NEW}`,
    `https://api.github.com/repos/melodic-software/ci-workflows/contents/.github/actions/mid/action.yml?ref=${NEW}`,
  ]);
});

test("relock.sh advances ci-workflows when transitive uses come through $/ self-repo composites", (t) => {
  const uvSha = "b".repeat(40);
  const uvPin = `astral-sh/setup-uv@${uvSha}`;
  const result = advance(t, {
    upstream: {
      ...UPSTREAM,
      [CI]: { commit: NEW, uses: [uvPin] },
      [uvPin]: { commit: uvSha },
    },
    actionFiles: {
      "melodic-software/ci-workflows/.github/actions/bump-versions": actionFile(
        ["$/.github/actions/setup-uv"],
      ),
      "melodic-software/ci-workflows/.github/actions/setup-uv": actionFile([
        uvPin,
      ]),
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
  assert.ok(result.after.includes(uvPin), result.after);
});
