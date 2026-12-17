"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const test = require("node:test");
const {
  FIXTURE_BRANCH,
  FIXTURE_PATH,
  FIXTURE_CONTENT,
  SYNC_BRANCH,
  assertQuiet,
  prepareSync,
  fakeGithub,
  runPublish,
  callNames,
  withPrepared,
  richTarget,
} = require("./standards-sync-fixtures.cjs");

test("Open or update reviewed sync PR creates the branch and PR from the prepared tree and logs no target content", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
  try {
    const prepared = prepareSync(root);
    const run = await runPublish(root, prepared, fakeGithub({}));
    assertQuiet(run.logs);
    const tree = run.calls.find((call) => call.name === "createTree").args;
    assert.equal(tree.base_tree, prepared.outputs["base-tree"]);
    const file = { mode: "100644", type: "blob" };
    assert.deepEqual(tree.tree, [
      { path: FIXTURE_PATH, ...file, content: `${FIXTURE_CONTENT}\n` },
      { path: "managed.md", ...file, content: "synced\n" },
      { path: "retired.md", ...file, sha: null },
    ]);
    const commit = run.calls.find((call) => call.name === "createCommit").args;
    assert.deepEqual(commit.parents, [prepared.baseSha]);
    assert.equal(commit.message, "chore: sync standards components (fixture)");
    assert.deepEqual(run.calls.find((call) => call.name === "createRef").args, {
      owner: "fixture-owner",
      repo: "fixture-repo",
      ref: `refs/heads/${SYNC_BRANCH}`,
      sha: "c".repeat(40),
    });
    const pull = run.calls.find((call) => call.name === "pulls.create").args;
    assert.equal(pull.base, FIXTURE_BRANCH);
    assert.equal(pull.head, `fixture-owner:${SYNC_BRANCH}`);
    assert.equal(pull.body, "Fixture body.\n");
    assert.deepEqual(
      run.calls.find((call) => call.name === "addLabels").args.labels,
      ["standards-sync"],
    );
    assert.deepEqual(run.outputs, {
      "pull-request-branch": SYNC_BRANCH,
      "pull-request-operation": "created",
      "pull-request-head-sha": "c".repeat(40),
      "pull-request-number": "41",
      "pull-request-url": "https://example.test/pull/41",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Open or update reviewed sync PR leaves a branch that already holds the sync and only refreshes its PR", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
  try {
    const prepared = prepareSync(root);
    const head = "d".repeat(40);
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({
        branchHead: head,
        headCommit: {
          tree: { sha: prepared.outputs.tree },
          parents: [{ sha: prepared.baseSha }],
        },
        prExists: true,
      }),
    );
    assertQuiet(run.logs);
    assert.ok(!callNames(run.calls).includes("createCommit"));
    assert.ok(!callNames(run.calls).includes("updateRef"));
    assert.equal(
      run.calls.find((call) => call.name === "pulls.update").args.pull_number,
      17,
    );
    assert.equal(run.outputs["pull-request-operation"], "none");
    assert.equal(run.outputs["pull-request-head-sha"], head);
    assert.equal(run.outputs["pull-request-number"], "17");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Open or update reviewed sync PR force-resets a stale branch onto the default branch head", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
  try {
    const prepared = prepareSync(root);
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({
        branchHead: "d".repeat(40),
        headCommit: {
          tree: { sha: prepared.outputs.tree },
          parents: [{ sha: "e".repeat(40) }],
        },
        prExists: true,
      }),
    );
    assertQuiet(run.logs);
    assert.deepEqual(run.calls.find((call) => call.name === "updateRef").args, {
      owner: "fixture-owner",
      repo: "fixture-repo",
      ref: `heads/${SYNC_BRANCH}`,
      sha: "c".repeat(40),
      force: true,
    });
    assert.equal(run.outputs["pull-request-operation"], "updated");
    assert.equal(run.outputs["pull-request-head-sha"], "c".repeat(40));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Open or update reviewed sync PR resets the branch to the default branch and opens no PR when nothing changed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
  try {
    const prepared = prepareSync(root);
    prepared.outputs.tree = prepared.outputs["base-tree"];
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({ branchHead: "d".repeat(40) }),
    );
    assertQuiet(run.logs);
    assert.deepEqual(callNames(run.calls), ["getRef", "getRef", "updateRef"]);
    assert.equal(run.calls[2].args.sha, prepared.baseSha);
    assert.equal(run.outputs["pull-request-operation"], "none");
    assert.equal(run.outputs["pull-request-number"], undefined);

    const fresh = await runPublish(root, prepared, fakeGithub({}));
    assert.deepEqual(callNames(fresh.calls), ["getRef"]);
    assert.equal(fresh.outputs["pull-request-head-sha"], prepared.baseSha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const BINARY_FILES = {
  "a.bin": Buffer.from(`\xff${FIXTURE_CONTENT}`, "latin1"),
  "b.bin": Buffer.from(`\0${FIXTURE_CONTENT}`),
};
const binaryTarget = {
  changeTarget: (target) => {
    for (const [name, bytes] of Object.entries(BINARY_FILES)) {
      fs.writeFileSync(path.join(target, name), bytes);
    }
  },
};

const failingCalls = [
  ["getRef", "read sync branch", {}],
  ["getCommit", "read sync branch commit", { stale: true }],
  ["createBlob", "create blob", { fixture: binaryTarget }],
  ["createTree", "create tree", {}],
  ["createCommit", "create commit", {}],
  ["createRef", "create sync branch", {}],
  ["updateRef", "update sync branch", { stale: true }],
  ["repos.get", "read target repository", {}],
  ["pulls.create", "create pull request", {}],
  ["pulls.list", "list pull requests", { prExists: true }],
  ["pulls.update", "update pull request", { prExists: true }],
  ["addLabels", "add labels", {}],
];

for (const [
  call,
  operation,
  { stale = false, prExists = false, fixture },
] of failingCalls) {
  test(`a failed ${call} call fails the step naming only "${operation}" and its status`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
    try {
      const prepared = prepareSync(root, fixture);
      const run = await runPublish(
        root,
        prepared,
        fakeGithub({
          failAt: call,
          prExists,
          branchHead: stale ? "d".repeat(40) : null,
          headCommit: {
            tree: { sha: prepared.outputs.tree },
            parents: [{ sha: "e".repeat(40) }],
          },
        }),
      );
      assert.ok(callNames(run.calls).includes(call), `${call} must be reached`);
      assertQuiet(run.logs);
      assert.ok(
        run.logs.endsWith(
          `failed: Publishing the sync PR stopped: ${operation} failed (HTTP 503).`,
        ),
        run.logs,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test("a sync branch on the current base with a different tree is reset", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({
        branchHead: "d".repeat(40),
        headCommit: {
          tree: { sha: "f".repeat(40) },
          parents: [{ sha: prepared.baseSha }],
        },
        prExists: true,
      }),
    );
    assert.equal(
      run.calls.find((call) => call.name === "updateRef").args.sha,
      "c".repeat(40),
    );
    assert.equal(run.outputs["pull-request-operation"], "updated");
  }));

test("a sync branch that moves before the reset is left as pushed and fails the step", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({
        branchHead: "d".repeat(40),
        refAfterRead: "9".repeat(40),
        headCommit: {
          tree: { sha: "f".repeat(40) },
          parents: [{ sha: prepared.baseSha }],
        },
      }),
    );
    assert.ok(!callNames(run.calls).includes("updateRef"));
    assert.ok(!callNames(run.calls).includes("pulls.create"));
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: the sync branch moved from d{40} after this run first read it, so it was not reset; a push after this check and before the reset would still be overwritten\.$/u,
    );
  }));

test("a tree the API builds differently from the prepared tree fails before any commit", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.apiTree = "8".repeat(40);
    const run = await runPublish(root, prepared, fake);
    assert.ok(!callNames(run.calls).includes("createCommit"));
    assert.ok(!callNames(run.calls).includes("createRef"));
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: the API built tree 8{40}/u,
    );
  }));

test("a PR a retried create already made for a new branch reports as created", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({ prExists: true }),
    );
    assert.ok(callNames(run.calls).includes("pulls.update"));
    assert.equal(run.outputs["pull-request-operation"], "created");
    assert.equal(run.outputs["pull-request-number"], "17");
  }));

test("a target with mode, symlink, gitlink, type and unusual-path changes across tree chunks publishes the prepared tree", () =>
  withPrepared(async (root, prepared) => {
    assert.equal(prepared.status, 0, prepared.log);
    assertQuiet(prepared.log);
    const run = await runPublish(root, prepared, fakeGithub({}));
    assertQuiet(run.logs);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    const trees = run.calls.filter((call) => call.name === "createTree");
    assert.deepEqual(
      trees.map((call) => call.args.tree.length),
      [100, 28],
      "128 changes take two tree requests of at most 100",
    );
    assert.equal(trees[0].args.base_tree, prepared.outputs["base-tree"]);
    assert.notEqual(trees[1].args.base_tree, prepared.outputs["base-tree"]);
    const entries = Object.fromEntries(
      trees
        .flatMap((call) => call.args.tree)
        .map((entry) => [entry.path, entry]),
    );
    assert.equal(entries["run.sh"].mode, "100755");
    assert.equal(entries["becomes-link.txt"].mode, "120000");
    assert.equal(entries["added-link"].mode, "120000");
    assert.deepEqual(
      [entries["vendor/sub"].mode, entries["vendor/sub"].type],
      ["160000", "commit"],
    );
    assert.ok(entries["dir with space/naïve café.txt"]);
    assert.equal(
      run.calls.find((call) => call.name === "createCommit").args.tree,
      prepared.outputs.tree,
    );
    assert.equal(run.outputs["pull-request-operation"], "created");
  }, richTarget));

test("a created PR whose node is not yet resolvable gets its labels on retry", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    const unresolved = () =>
      Object.assign(
        new Error("Could not resolve to a node with the global id"),
        { status: 422 },
      );
    let tries = 0;
    fake.github.rest.issues.addLabels = async (args) => {
      fake.calls.push({ name: "addLabels", args });
      tries += 1;
      if (tries < 3) throw unresolved();
      return { data: [] };
    };
    const run = await runPublish(root, prepared, fake);
    assert.equal(tries, 3);
    assert.doesNotMatch(run.logs, /failed:/u);
    assert.equal(run.outputs["pull-request-operation"], "created");

    const updated = fakeGithub({
      branchHead: "d".repeat(40),
      headCommit: {
        tree: { sha: prepared.outputs.tree },
        parents: [{ sha: prepared.baseSha }],
      },
      prExists: true,
    });
    let updatedTries = 0;
    updated.github.rest.issues.addLabels = async () => {
      updatedTries += 1;
      throw unresolved();
    };
    const noRetry = await runPublish(root, prepared, updated);
    assert.equal(
      updatedTries,
      1,
      "an existing PR's label failure is not retried",
    );
    assert.match(
      noRetry.logs,
      /failed: Publishing the sync PR stopped: add labels failed \(HTTP 422\)\.$/u,
    );
  }));

test("a body over 65536 characters is truncated with a warning", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(root, prepared, fakeGithub({}), {
      body: "x".repeat(70000),
    });
    assert.equal(
      run.calls.find((call) => call.name === "pulls.create").args.body.length,
      65536,
    );
    assert.match(
      run.logs,
      /warning: Pull request body is too long\. Truncating to 65536 characters\./u,
    );
  }));

test("no changes with the sync branch already at the base touches nothing", () =>
  withPrepared(async (root, prepared) => {
    prepared.outputs.tree = prepared.outputs["base-tree"];
    const run = await runPublish(
      root,
      prepared,
      fakeGithub({ branchHead: prepared.baseSha }),
    );
    assert.deepEqual(callNames(run.calls), ["getRef"]);
    assert.equal(run.outputs["pull-request-operation"], "none");
    assert.equal(run.outputs["pull-request-head-sha"], prepared.baseSha);
    assert.equal(run.outputs["pull-request-number"], undefined);
  }));

test("a malformed commit or tree id fails before any API call", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(root, prepared, fakeGithub({}), {
      env: { BASE_SHA: "not-a-sha", PREPARED_TREE: "" },
    });
    assert.deepEqual(run.calls, []);
    assert.equal(
      run.logs,
      "failed: BASE_SHA, PREPARED_TREE is not a commit or tree id.",
    );
  }));

test("a failed git command names the command and its exit code", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(root, prepared, fakeGithub({}), {
      env: { BASE_TREE: "0123456789012345678901234567890123456789" },
    });
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: git diff-tree failed \(exit 128\)\.$/u,
    );
  }));

test("an unexpected error names only its type and code location", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.github.rest.repos.get = async () => ({ data: null });
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped on an unexpected TypeError at publish-pr\.cjs:\d+:\d+\.$/u,
    );
  }));

const nowMs = 1_800_000_000_000;
const limitError = (status, headers = {}) =>
  Object.assign(
    new Error(`You have exceeded a secondary rate limit. ${FIXTURE_CONTENT}`),
    {
      status,
      response: { status, headers, data: { message: FIXTURE_CONTENT } },
    },
  );
const rateLimitLine = (seconds, retry) =>
  `create tree hit a rate limit (HTTP 403); waiting ${seconds} s before retry ${retry} of 2.`;

test("content writes after the first are paced one second apart", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(root, prepared, fakeGithub({}));
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    const writes = callNames(run.calls).filter((name) =>
      ["createBlob", "createTree", "createCommit"].includes(name),
    );
    assert.deepEqual(writes, [
      "createBlob",
      "createBlob",
      "createTree",
      "createCommit",
    ]);
    assert.deepEqual(run.sleeps, [1000, 1000, 1000]);
  }, binaryTarget));

const manyTextFiles = {
  changeTarget: (target) => {
    for (let index = 0; index < 40; index += 1) {
      fs.writeFileSync(
        path.join(target, `file-${index}.txt`),
        `naïve ${index}\n`,
      );
    }
  },
};

test("a sync of 40 text files makes one tree, commit, ref, pull request and label write each", () =>
  withPrepared(async (root, prepared) => {
    const created = await runPublish(root, prepared, fakeGithub({}));
    assert.deepEqual(callNames(created.calls), [
      "getRef",
      "createTree",
      "createCommit",
      "createRef",
      "repos.get",
      "pulls.create",
      "addLabels",
    ]);
    assert.equal(
      created.calls.find((call) => call.name === "createCommit").args.tree,
      prepared.outputs.tree,
    );

    const updated = await runPublish(
      root,
      prepared,
      fakeGithub({
        branchHead: "d".repeat(40),
        headCommit: {
          tree: { sha: "f".repeat(40) },
          parents: [{ sha: prepared.baseSha }],
        },
        prExists: true,
      }),
    );
    assert.deepEqual(callNames(updated.calls), [
      "getRef",
      "getCommit",
      "createTree",
      "createCommit",
      "getRef",
      "updateRef",
      "repos.get",
      "pulls.create",
      "pulls.list",
      "pulls.update",
      "addLabels",
    ]);
  }, manyTextFiles));

test("a file that is not UTF-8 or holds a NUL byte still goes through createBlob", () =>
  withPrepared(async (root, prepared) => {
    const run = await runPublish(root, prepared, fakeGithub({}));
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.deepEqual(
      run.calls
        .filter((call) => call.name === "createBlob")
        .map((call) => Buffer.from(call.args.content, "base64")),
      Object.values(BINARY_FILES),
    );
    assert.equal(
      run.calls.find((call) => call.name === "createCommit").args.tree,
      prepared.outputs.tree,
    );
  }, binaryTarget));

test("a rate-limited write waits the retry-after seconds", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.treeErrors = [limitError(403, { "retry-after": "7" })];
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.deepEqual(run.sleeps, [7000, 1000]);
    assert.ok(run.logs.includes(rateLimitLine(7, 1)), run.logs);
  }));

test("a rate-limited write with no quota left waits until the reset time", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.treeErrors = [
      limitError(429, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(nowMs / 1000 + 30),
      }),
    ];
    const run = await runPublish(root, prepared, fake, { now: () => nowMs });
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.equal(run.sleeps[0], 30000);
    assert.ok(
      run.logs.includes(
        "create tree hit a rate limit (HTTP 429); waiting 30 s before retry 1 of 2.",
      ),
    );
  }));

test("a rate-limited write with no wait header backs off from one minute", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.treeErrors = [limitError(403), limitError(403)];
    const run = await runPublish(root, prepared, fake);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.deepEqual(run.sleeps.slice(0, 2), [60000, 120000]);
    assert.ok(run.logs.includes(rateLimitLine(60, 1)));
    assert.ok(run.logs.includes(rateLimitLine(120, 2)));
  }));

test("a write still rate limited after two retries fails the step", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.treeErrors = [limitError(403), limitError(403), limitError(403)];
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.equal(
      callNames(run.calls).filter((name) => name === "createTree").length,
      3,
    );
    assert.ok(!callNames(run.calls).includes("createCommit"));
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: create tree failed \(HTTP 403\)\.$/u,
    );
  }));

test("a 403 that is not a rate limit is not retried", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.treeErrors = [
      Object.assign(new Error("Resource not accessible by integration"), {
        status: 403,
        response: { status: 403, headers: {} },
      }),
    ];
    const run = await runPublish(root, prepared, fake);
    assert.equal(
      callNames(run.calls).filter((name) => name === "createTree").length,
      1,
    );
    assert.deepEqual(run.sleeps, []);
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: create tree failed \(HTTP 403\)\.$/u,
    );
  }));

test("the publish step leaves 403 and 429 to its own rate-limit handling", () => {
  const action = fs.readFileSync(
    path.join(__dirname, "..", "actions", "publish-sync-pr", "action.yml"),
    "utf8",
  );
  const exempt = /^\s+retry-exempt-status-codes: (\S+)$/mu.exec(action)?.[1];
  assert.deepEqual(exempt?.split(",").sort(), [
    "400",
    "401",
    "403",
    "404",
    "422",
    "429",
  ]);
});

const referenceExists = () =>
  Object.assign(new Error("Reference already exists"), { status: 422 });

test("a create-branch retry that finds the branch at the new head counts as created", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({ refAfterRead: "c".repeat(40) });
    fake.github.rest.git.createRef = async (args) => {
      fake.calls.push({ name: "createRef", args });
      throw referenceExists();
    };
    const run = await runPublish(root, prepared, fake);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.equal(run.outputs["pull-request-operation"], "created");
    assert.equal(run.outputs["pull-request-head-sha"], "c".repeat(40));
  }));

test("a create-branch conflict with another head fails the step", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({ refAfterRead: "9".repeat(40) });
    fake.github.rest.git.createRef = async (args) => {
      fake.calls.push({ name: "createRef", args });
      throw referenceExists();
    };
    const run = await runPublish(root, prepared, fake);
    assert.ok(!callNames(run.calls).includes("pulls.create"));
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: create sync branch failed \(HTTP 422\)\.$/u,
    );
  }));

const dirBecomesFileAtChunkEdge = {
  addBaseFiles: (work) => {
    fs.mkdirSync(path.join(work, "docs"));
    fs.writeFileSync(path.join(work, "docs", "x.md"), "old docs\n");
  },
  changeTarget: (target) => {
    fs.rmSync(path.join(target, "docs"), { recursive: true });
    fs.writeFileSync(path.join(target, "docs"), "docs is a file now\n");
    for (let index = 0; index < 99; index += 1) {
      const name = `a-${String(index).padStart(3, "0")}.txt`;
      fs.writeFileSync(path.join(target, name), `${index}\n`);
    }
  },
};

test("a directory replaced by a file at a tree chunk edge publishes the prepared tree", () =>
  withPrepared(async (root, prepared) => {
    const raw = execFileSync(
      "git",
      [
        "diff-tree",
        "-r",
        "-z",
        "--no-renames",
        "--name-only",
        prepared.outputs["base-tree"],
        prepared.outputs.tree,
      ],
      { cwd: prepared.target, encoding: "utf8" },
    ).split("\0");
    assert.deepEqual(
      [raw[99], raw[100]],
      ["docs", "docs/x.md"],
      "the split falls between them",
    );
    const run = await runPublish(root, prepared, fakeGithub({}));
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    const sent = run.calls
      .filter((call) => call.name === "createTree")
      .flatMap((call) => call.args.tree.map((entry) => entry.path));
    assert.ok(
      !sent.includes("docs/x.md"),
      "the replaced subtree needs no deletion",
    );
    assert.equal(
      run.calls.find((call) => call.name === "createCommit").args.tree,
      prepared.outputs.tree,
    );
  }, dirBecomesFileAtChunkEdge));

test("a file replaced by a directory publishes the prepared tree", () =>
  withPrepared(
    async (root, prepared) => {
      const run = await runPublish(root, prepared, fakeGithub({}));
      assert.doesNotMatch(run.logs, /failed:/u, run.logs);
      assert.equal(
        run.calls.find((call) => call.name === "createCommit").args.tree,
        prepared.outputs.tree,
      );
    },
    {
      addBaseFiles: (work) =>
        fs.writeFileSync(path.join(work, "notes"), "a file\n"),
      changeTarget: (target) => {
        fs.rmSync(path.join(target, "notes"));
        fs.mkdirSync(path.join(target, "notes"));
        fs.writeFileSync(
          path.join(target, "notes", "a.md"),
          "a directory now\n",
        );
      },
    },
  ));

const limitedCalls = (run) =>
  run.calls
    .filter((call) => call.name.startsWith("limited "))
    .map((call) => call.name)
    .sort();

test("every API call on the new-branch path waits out a rate limit and then succeeds", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({ refAfterRead: "c".repeat(40) });
    const run = await runPublish(root, prepared, fake, {
      rateLimitFirstCall: true,
    });
    assertQuiet(run.logs);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.deepEqual(limitedCalls(run), [
      "limited git.createBlob",
      "limited git.createCommit",
      "limited git.createRef",
      "limited git.createTree",
      "limited git.getRef",
      "limited issues.addLabels",
      "limited pulls.create",
      "limited repos.get",
    ]);
    assert.equal(run.outputs["pull-request-operation"], "created");
    assert.equal(run.sleeps.filter((ms) => ms === 2000).length, 8);
  }, binaryTarget));

test("every API call on the update path waits out a rate limit and then succeeds", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({
      branchHead: "d".repeat(40),
      headCommit: {
        tree: { sha: "f".repeat(40) },
        parents: [{ sha: prepared.baseSha }],
      },
      prExists: true,
    });
    const run = await runPublish(root, prepared, fake, {
      rateLimitFirstCall: true,
    });
    assertQuiet(run.logs);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    for (const name of [
      "limited git.updateRef",
      "limited pulls.create",
      "limited pulls.list",
      "limited pulls.update",
      "limited issues.addLabels",
      "limited git.getCommit",
    ]) {
      assert.ok(limitedCalls(run).includes(name), name);
    }
    assert.ok(
      run.logs.includes("update sync branch hit a rate limit"),
      run.logs,
    );
    assert.ok(
      run.logs.includes("create pull request hit a rate limit"),
      run.logs,
    );
    assert.ok(run.logs.includes("add labels hit a rate limit"), run.logs);
    assert.equal(run.outputs["pull-request-operation"], "updated");
  }));

test("a rate-limit wait of up to 300 s is taken", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.treeErrors = [limitError(403, { "retry-after": "300" })];
    const run = await runPublish(root, prepared, fake);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.equal(run.sleeps[0], 300000);
  }));

test("rate-limit waits across the whole step stop at 300 s", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    for (const method of ["createCommit", "createRef"]) {
      const succeed = fake.github.rest.git[method];
      let limited = false;
      fake.github.rest.git[method] = async (args) => {
        if (limited) return succeed(args);
        limited = true;
        throw limitError(403, { "retry-after": "200" });
      };
    }
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.deepEqual(run.sleeps, [1000, 200000]);
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: create sync branch hit a rate limit \(HTTP 403\) that needs a 200 s wait, bringing this step's waits to 400 s, over the 300 s limit\.$/u,
    );
  }));

for (const [source, headers] of [
  ["retry-after", { "retry-after": "900" }],
  [
    "the reset time",
    {
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(nowMs / 1000 + 3600),
    },
  ],
]) {
  test(`a rate-limit wait from ${source} over 300 s fails the step instead of waiting`, () =>
    withPrepared(async (root, prepared) => {
      const fake = fakeGithub({});
      fake.treeErrors = [limitError(429, headers)];
      const run = await runPublish(root, prepared, fake, { now: () => nowMs });
      assertQuiet(run.logs);
      assert.deepEqual(run.sleeps, []);
      const seconds = source === "retry-after" ? 900 : 3600;
      assert.match(
        run.logs,
        new RegExp(
          `failed: Publishing the sync PR stopped: create tree hit a rate limit \\(HTTP 429\\) that needs a ${seconds} s wait, bringing this step's waits to ${seconds} s, over the 300 s limit\\.$`,
          "u",
        ),
      );
    }));
}

test("a create-pull-request retry that finds the PR its rate-limited first attempt opened continues with it", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    let creates = 0;
    fake.github.rest.pulls.create = async (args) => {
      creates += 1;
      fake.calls.push({ name: "pulls.create", args });
      if (creates === 1) throw limitError(403, { "retry-after": "3" });
      throw Object.assign(
        new Error(
          `Validation Failed: A pull request already exists for fixture-owner:${args.head.split(":").pop()}.`,
        ),
        { status: 422 },
      );
    };
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.equal(creates, 2);
    assert.ok(run.sleeps.includes(3000), String(run.sleeps));
    assert.deepEqual(
      callNames(run.calls).filter((name) => name.startsWith("pulls.")),
      ["pulls.create", "pulls.create", "pulls.list", "pulls.update"],
    );
    assert.equal(run.outputs["pull-request-number"], "17");
  }));

test("a sync branch that moves while a rate-limited reset waits is re-read and left as pushed", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({
      branchHead: "d".repeat(40),
      headCommit: {
        tree: { sha: "f".repeat(40) },
        parents: [{ sha: prepared.baseSha }],
      },
    });
    let resets = 0;
    fake.github.rest.git.getRef = async (args) => {
      fake.calls.push({ name: "getRef", args });
      return { data: { object: { sha: (resets > 0 ? "9" : "d").repeat(40) } } };
    };
    fake.github.rest.git.updateRef = async (args) => {
      resets += 1;
      fake.calls.push({ name: "updateRef", args });
      throw limitError(429, { "retry-after": "5" });
    };
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.equal(resets, 1);
    assert.ok(run.sleeps.includes(5000), String(run.sleeps));
    assert.ok(!callNames(run.calls).includes("pulls.create"));
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: the sync branch moved from d{40} after this run first read it, so it was not reset; a push after this check and before the reset would still be overwritten\.$/u,
    );
  }));

test("an open pull request with the sync label from another head repository is not adopted", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({ prExists: true });
    fake.github.rest.pulls.list = async (args) => {
      fake.calls.push({ name: "pulls.list", args });
      return {
        data: [
          {
            number: 23,
            head: {
              label: `fixture-owner:${args.head.split(":").pop()}`,
              repo: { full_name: "fixture-fork/fixture-repo" },
            },
          },
        ],
      };
    };
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.ok(!callNames(run.calls).includes("pulls.update"));
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: no open sync pull request was found\.$/u,
    );
  }));

test("a rate limit on the sync branch read that needs more than 300 s keeps its message", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({});
    fake.github.rest.git.getRef = async (args) => {
      fake.calls.push({ name: "getRef", args });
      throw limitError(429, { "retry-after": "900" });
    };
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.deepEqual(run.sleeps, []);
    assert.match(
      run.logs,
      /failed: Publishing the sync PR stopped: read sync branch hit a rate limit \(HTTP 429\) that needs a 900 s wait, bringing this step's waits to 900 s, over the 300 s limit\.$/u,
    );
  }));

test("a reset that took effect before its rate-limit reply is not sent again", () =>
  withPrepared(async (root, prepared) => {
    const fake = fakeGithub({
      branchHead: "d".repeat(40),
      headCommit: {
        tree: { sha: "f".repeat(40) },
        parents: [{ sha: prepared.baseSha }],
      },
    });
    let branchSha = "d".repeat(40);
    let resets = 0;
    fake.github.rest.git.getRef = async (args) => {
      fake.calls.push({ name: "getRef", args });
      return { data: { object: { sha: branchSha } } };
    };
    fake.github.rest.git.updateRef = async (args) => {
      resets += 1;
      fake.calls.push({ name: "updateRef", args });
      branchSha = args.sha;
      throw limitError(429, { "retry-after": "5" });
    };
    const run = await runPublish(root, prepared, fake);
    assertQuiet(run.logs);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.equal(resets, 1);
    assert.equal(run.outputs["pull-request-head-sha"], "c".repeat(40));
    assert.equal(run.outputs["pull-request-number"], "41");
  }));

test("REPOSITORY and OPTIONS_JSON resolve target identity, paths, and options fail-closed", () =>
  withPrepared(async (root, prepared) => {
    const bodyPath = path.join(root, "from-default-body.md");
    fs.writeFileSync(bodyPath, "Fixture body.\n");
    const run = await runPublish(root, prepared, fakeGithub({}), {
      env: {
        OWNER: "",
        REPO: "",
        REPOSITORY: "fixture-owner/fixture-repo",
        BRANCH: "",
        TITLE: "",
        LABELS: "",
        TARGET_PATH: "",
        BODY_PATH: "",
        DEFAULT_TARGET_PATH: prepared.target,
        DEFAULT_BODY_PATH: bodyPath,
        OPTIONS_JSON: JSON.stringify({
          branch: "chore/standards-sync",
          title: "chore: sync standards components",
          labels: "standards-sync",
        }),
      },
    });
    assertQuiet(run.logs);
    assert.doesNotMatch(run.logs, /failed:/u, run.logs);
    assert.equal(run.outputs["pull-request-number"], "41");
    assert.equal(run.outputs["pull-request-branch"], "chore/standards-sync");

    const badJson = await runPublish(root, prepared, fakeGithub({}), {
      env: { OPTIONS_JSON: "{bad" },
    });
    assert.match(
      badJson.logs,
      /failed: Publishing the sync PR stopped: OPTIONS_JSON is not valid JSON\.$/u,
    );

    const badRepo = await runPublish(root, prepared, fakeGithub({}), {
      env: { OWNER: "", REPO: "", REPOSITORY: "not-a-repo" },
    });
    assert.match(
      badRepo.logs,
      /failed: Publishing the sync PR stopped: REPOSITORY must be in owner\/repo form\.$/u,
    );
  }));
