"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const util = require("node:util");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const repoRoot = path.join(__dirname, "..", "..");
const workflow = fs.readFileSync(
  path.join(repoRoot, ".github", "workflows", "maintenance-sync-standards.yml"),
  "utf8",
);
const syncJob = workflow.match(/\n {2}sync:\n([\s\S]*)$/u)?.[1] ?? "";
const checkoutScript = path.join(
  repoRoot,
  ".github",
  "actions",
  "download-sync-target",
  "checkout.sh",
);
const publishModule = path.join(
  repoRoot,
  ".github",
  "actions",
  "publish-sync-pr",
  "publish-pr.cjs",
);

const FIXTURE_SUBJECT = "fixture: zebra quartz subject that must stay private";
const FIXTURE_BRANCH = "fixture-trunk-7c1d";
const FIXTURE_PATH = "fixture-private-notes.txt";
const FIXTURE_TOKEN = "ghs_fixtureTokenValue000000000000000000";
const FIXTURE_CONTENT = "walrus ledger line only the target holds";
const SYNC_BRANCH = "chore/standards-sync";

function steps(block) {
  return block
    .split(/\n(?= {6}- name: )/u)
    .filter((step) => /^ {6}- name: /u.test(step));
}

function runBlocks(block) {
  return steps(block)
    .map((step) => step.match(/\n {8}run: \|\n([\s\S]*)$/u)?.[1])
    .filter(Boolean);
}

function usesOf(block) {
  return [...block.matchAll(/^\s+uses: (\S+)/gmu)].map((match) => match[1]);
}

const THIRD_PARTY_ACTIONS_REVIEWED_AS_QUIET = new Set([
  "actions/create-github-app-token",
  "actions/setup-node",
  "actions/github-script",
]);

function unreviewedUses(stepText, seen = new Set()) {
  const found = [];
  for (const uses of usesOf(stepText)) {
    if (uses.startsWith("$/")) {
      const actionDir = path.join(repoRoot, uses.slice(2));
      if (seen.has(actionDir)) continue;
      seen.add(actionDir);
      const action = fs.readFileSync(
        path.join(actionDir, "action.yml"),
        "utf8",
      );
      found.push(...unreviewedUses(action, seen));
      continue;
    }
    const name = uses.split("@")[0];
    if (THIRD_PARTY_ACTIONS_REVIEWED_AS_QUIET.has(name)) continue;
    const standardsCheckout =
      name === "actions/checkout" &&
      /\n {10}repository: melodic-software\/standards\n/u.test(stepText);
    if (!standardsCheckout) found.push(uses);
  }
  return found;
}

test("per-target steps run no action that prints a target's git output", () => {
  assert.ok(syncJob.length > 0, "the sync job must exist");
  const offenders = steps(syncJob).flatMap((step) =>
    unreviewedUses(step).map(
      (uses) => `${step.match(/- name: (.*)/u)[1]}: ${uses}`,
    ),
  );
  assert.deepEqual(offenders, []);
});

test("per-target inline scripts run no git command that prints commits or branches", () => {
  const printing =
    /\bgit\s+(?:-C\s+\S+\s+)?(?:checkout|switch|reset|log|show|status|fetch|pull|clone|cherry-pick|rebase|merge|commit|branch|stash|diff)\b/u;
  const offenders = runBlocks(syncJob).filter((script) =>
    printing.test(script),
  );
  assert.deepEqual(offenders, []);
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeTarget(root, addBaseFiles = () => {}) {
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  git(work, "init", "-q", "-b", FIXTURE_BRANCH);
  git(work, "config", "user.email", "fixture@example.com");
  git(work, "config", "user.name", "fixture");
  git(work, "config", "commit.gpgsign", "false");
  git(work, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(work, ".gitattributes"), "*.txt text eol=lf\n");
  fs.writeFileSync(path.join(work, "retired.md"), "old\n");
  addBaseFiles(work);
  git(work, "add", "-A");
  git(work, "commit", "-qm", FIXTURE_SUBJECT);
  const remote = path.join(root, "server", "fixture-owner", "fixture-repo");
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  git(root, "clone", "-q", "--bare", work, remote);
  return { remote, baseSha: git(work, "rev-parse", "HEAD") };
}

function runCheckout(root, extraEnv = {}) {
  const result = spawnSync("bash", [checkoutScript], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_SERVER_URL: `file://${path.join(root, "server")}`,
      TARGET: "fixture-owner/fixture-repo",
      TARGET_PATH: ".target",
      TOKEN: FIXTURE_TOKEN,
      ...extraEnv,
    },
  });
  return { ...result, log: `${result.stdout}${result.stderr}` };
}

function extractRunScript(name) {
  const step = steps(syncJob).find((text) =>
    text.includes(`- name: ${name}\n`),
  );
  assert.ok(step, `step "${name}" must exist`);
  const body = step.match(/\n {8}run: \|\n([\s\S]*)$/u)?.[1] ?? "";
  return body
    .split("\n")
    .map((line) => line.slice(10))
    .join("\n");
}

function assertQuiet(log) {
  for (const secret of [
    FIXTURE_SUBJECT,
    FIXTURE_BRANCH,
    FIXTURE_PATH,
    FIXTURE_TOKEN,
    FIXTURE_CONTENT,
    Buffer.from(`${FIXTURE_CONTENT}\n`).toString("base64"),
  ]) {
    assert.ok(!log.includes(secret), `log must not contain ${secret}:\n${log}`);
  }
}

function withTempDir(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Check out target checks out the default branch head and prints none of the target's content", () =>
  withTempDir((root) => {
    const { baseSha } = makeTarget(root);
    fs.mkdirSync(path.join(root, ".target"));
    fs.writeFileSync(
      path.join(root, ".target", "stale.txt"),
      "left by an earlier job\n",
    );
    const result = runCheckout(root);
    assert.equal(result.status, 0, result.log);
    assertQuiet(result.log);
    const target = path.join(root, ".target");
    assert.equal(git(target, "rev-parse", "HEAD"), baseSha);
    assert.equal(git(target, "status", "--porcelain"), "");
    assert.ok(!fs.existsSync(path.join(target, "stale.txt")));
    assert.equal(git(target, "rev-parse", "--is-shallow-repository"), "true");
    const header = Buffer.from(`x-access-token:${FIXTURE_TOKEN}`).toString(
      "base64",
    );
    assert.match(result.log, new RegExp(`^::add-mask::${header}$`, "mu"));
    const config = fs.readFileSync(path.join(target, ".git", "config"), "utf8");
    assert.doesNotMatch(config, /extraheader|AUTHORIZATION/iu);
    assert.ok(!config.includes(header) && !config.includes(FIXTURE_TOKEN));
  }));

test("Check out target fails with a message that names no target content", () =>
  withTempDir((root) => {
    makeTarget(root);
    fs.rmSync(path.join(root, "server"), { recursive: true });
    const result = runCheckout(root);
    assert.notEqual(result.status, 0);
    assert.match(
      result.log,
      /^::error::Could not read the target's default branch/mu,
    );
    assertQuiet(result.log);
  }));

function prepareSync(root, { addBaseFiles, changeTarget = () => {} } = {}) {
  const { baseSha } = makeTarget(root, addBaseFiles);
  assert.equal(runCheckout(root).status, 0);
  const target = path.join(root, ".target");
  fs.writeFileSync(path.join(target, FIXTURE_PATH), `${FIXTURE_CONTENT}\r\n`);
  fs.writeFileSync(path.join(target, "managed.md"), "synced\n");
  fs.rmSync(path.join(target, "retired.md"));
  changeTarget(target);
  const output = path.join(root, "prepared.output");
  const result = spawnSync(
    "bash",
    ["-c", extractRunScript("Compute the prepared sync tree")],
    {
      cwd: target,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_INDEX_FILE: path.join(root, "prepared.index"),
        GITHUB_OUTPUT: output,
      },
    },
  );
  const outputs = Object.fromEntries(
    fs
      .readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  return {
    target,
    baseSha,
    outputs,
    log: `${result.stdout}${result.stderr}`,
    status: result.status,
  };
}

test("Compute the prepared sync tree prints no target path git warns about", () =>
  withTempDir((root) => {
    const prepared = prepareSync(root);
    assert.equal(prepared.status, 0, prepared.log);
    assertQuiet(prepared.log);
    assert.equal(prepared.outputs["base-sha"], prepared.baseSha);
  }));

function octokitShapedErrorCarryingTargetContent(args) {
  return Object.assign(
    new Error(
      `Server Error: ${FIXTURE_SUBJECT} at ${FIXTURE_BRANCH} in ${FIXTURE_PATH}`,
    ),
    {
      name: "HttpError",
      status: 503,
      request: {
        method: "POST",
        url: `https://api.github.test/repos/fixture-owner/fixture-repo/git/refs/heads/${FIXTURE_BRANCH}`,
        headers: { authorization: "token [REDACTED]" },
        body: JSON.stringify({ ...args, note: FIXTURE_CONTENT }),
      },
      response: { status: 503, data: { message: FIXTURE_CONTENT } },
    },
  );
}

function fakeGithub({
  branchHead = null,
  headCommit,
  prExists = false,
  failAt,
  refAfterRead,
}) {
  const calls = [];
  const record = (name, result) => async (args) => {
    calls.push({ name, args });
    if (name === failAt) throw octokitShapedErrorCarryingTargetContent(args);
    if (result instanceof Error) throw result;
    return { data: typeof result === "function" ? result(args) : result };
  };
  const notFound = Object.assign(new Error("Not Found"), { status: 404 });
  const alreadyExists = Object.assign(
    new Error(
      `Validation Failed: A pull request already exists for fixture-owner:${SYNC_BRANCH}.`,
    ),
    { status: 422 },
  );
  let blobs = 0;
  const github = {
    rest: {
      git: {
        getRef: record("getRef", () => {
          const reads = calls.filter((call) => call.name === "getRef").length;
          const sha = reads > 1 && refAfterRead ? refAfterRead : branchHead;
          if (!sha) throw notFound;
          return { object: { sha } };
        }),
        getCommit: record("getCommit", headCommit),
        createBlob: record("createBlob", () => ({
          sha: `${++blobs}`.padStart(40, "a"),
        })),
        createTree: record("createTree", null),
        createCommit: record("createCommit", {
          sha: "c".repeat(40),
          verification: { verified: true },
        }),
        createRef: record("createRef", {}),
        updateRef: record("updateRef", {}),
      },
      pulls: {
        create: record(
          "pulls.create",
          prExists
            ? alreadyExists
            : { number: 41, html_url: "https://example.test/pull/41" },
        ),
        list: record("pulls.list", [
          { number: 17, head: { label: `fixture-owner:${SYNC_BRANCH}` } },
        ]),
        update: record("pulls.update", {
          number: 17,
          html_url: "https://example.test/pull/17",
        }),
      },
      repos: { get: record("repos.get", { default_branch: FIXTURE_BRANCH }) },
      issues: { addLabels: record("addLabels", []) },
    },
    paginate: async (fn, args) => (await fn(args)).data,
  };
  return { github, calls, failAt };
}

const VALID_TREE_ENTRY = {
  100644: "blob",
  100755: "blob",
  120000: "blob",
  160000: "commit",
  "040000": "tree",
};

function buildTreeLikeTheApi(cwd, root, { base_tree, tree }) {
  for (const entry of tree) {
    if (VALID_TREE_ENTRY[entry.mode] !== entry.type) {
      throw Object.assign(new Error("Validation Failed"), { status: 422 });
    }
  }
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, "api.index") };
  execFileSync("git", ["read-tree", base_tree], { cwd, env });
  const records = tree.map((entry) =>
    entry.sha === null
      ? `0 ${"0".repeat(40)}\t${entry.path}\0`
      : `${entry.mode} ${entry.sha}\t${entry.path}\0`,
  );
  execFileSync("git", ["update-index", "-z", "--index-info"], {
    cwd,
    env,
    input: records.join(""),
  });
  return execFileSync("git", ["write-tree"], {
    cwd,
    env,
    encoding: "utf8",
  }).trim();
}

async function runPublish(
  root,
  prepared,
  fake,
  { body = "Fixture body.\n", env: envOverrides = {} } = {},
) {
  const bodyPath = path.join(root, "body.md");
  fs.writeFileSync(bodyPath, body);
  const logs = [];
  const outputs = {};
  const core = {
    info: (message) => logs.push(message),
    warning: (message) => logs.push(`warning: ${message}`),
    setFailed: (message) => logs.push(`failed: ${message}`),
    setOutput: (key, value) => {
      outputs[key] = value;
    },
  };
  fake.github.rest.git.createBlob = async (args) => {
    fake.calls.push({ name: "createBlob", args });
    if (fake.failAt === "createBlob")
      throw octokitShapedErrorCarryingTargetContent(args);
    const sha = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: prepared.target,
      input: Buffer.from(args.content, "base64"),
      encoding: "utf8",
    }).trim();
    return { data: { sha } };
  };
  fake.github.rest.git.createTree = async (args) => {
    fake.calls.push({ name: "createTree", args });
    if (fake.failAt === "createTree")
      throw octokitShapedErrorCarryingTargetContent(args);
    const sha =
      fake.apiTree ?? buildTreeLikeTheApi(prepared.target, root, args);
    return { data: { sha } };
  };
  const { publishSyncPr } = require(publishModule);
  await publishSyncPr({
    github: fake.github,
    core,
    sleep: async () => {},
    env: {
      OWNER: "fixture-owner",
      REPO: "fixture-repo",
      BRANCH: SYNC_BRANCH,
      BASE_SHA: prepared.outputs["base-sha"],
      BASE_TREE: prepared.outputs["base-tree"],
      PREPARED_TREE: prepared.outputs.tree,
      COMMIT_MESSAGE: "chore: sync standards components (fixture)",
      TITLE: "chore: sync standards components",
      BODY_PATH: bodyPath,
      LABELS: "standards-sync",
      TARGET_PATH: prepared.target,
      ...envOverrides,
    },
  }).catch((error) => {
    logs.push(
      `github-script prints a rejected error whole: ${util.inspect(error, { depth: null })}`,
    );
  });
  return { logs: logs.join("\n"), outputs, calls: fake.calls };
}

const callNames = (calls) => calls.map((call) => call.name);

test("Open or update reviewed sync PR creates the branch and PR from the prepared tree and logs no target content", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
  try {
    const prepared = prepareSync(root);
    const run = await runPublish(root, prepared, fakeGithub({}));
    assertQuiet(run.logs);
    const tree = run.calls.find((call) => call.name === "createTree").args;
    assert.equal(tree.base_tree, prepared.outputs["base-tree"]);
    assert.deepEqual(
      tree.tree.map(({ path: entry, mode, type, sha }) => [
        entry,
        mode,
        type,
        sha === null,
      ]),
      [
        [FIXTURE_PATH, "100644", "blob", false],
        ["managed.md", "100644", "blob", false],
        ["retired.md", "100644", "blob", true],
      ],
    );
    const blobs = run.calls.filter((call) => call.name === "createBlob");
    assert.deepEqual(
      blobs.map((call) =>
        Buffer.from(call.args.content, "base64").toString("utf8"),
      ),
      [`${FIXTURE_CONTENT}\n`, "synced\n"],
    );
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

const failingCalls = [
  ["getRef", "read sync branch", {}],
  ["getCommit", "read sync branch commit", { stale: true }],
  ["createBlob", "create blob", {}],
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
  { stale = false, prExists = false },
] of failingCalls) {
  test(`a failed ${call} call fails the step naming only "${operation}" and its status`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
    try {
      const prepared = prepareSync(root);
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

async function withPrepared(fn, fixture) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-quiet-log-"));
  try {
    return await fn(root, prepareSync(root, fixture));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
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

test("every github-script entry in the per-target job contains a failing API without logging its request", async () => {
  const actions = path.join(repoRoot, ".github", "actions");
  const entries = [
    ["publish-sync-pr/publish-pr.cjs", "publishSyncPr"],
    ["reconcile-sync-branch/reconcile-branch.cjs", "reconcileSyncBranch"],
    ["check-sync-merge-queue/check-queue.cjs", "checkSyncMergeQueue"],
    ["enable-sync-automerge/arm-automerge.cjs", "enableSyncAutomerge"],
  ];
  const throwing = () =>
    new Proxy(async () => {}, {
      get: (_target, key) => (key === "then" ? undefined : throwing()),
      apply: async (_target, _this, args) => {
        throw octokitShapedErrorCarryingTargetContent(args[0] ?? {});
      },
    });
  for (const [file, name] of entries) {
    const logs = [];
    const core = {
      info: (message) => logs.push(message),
      warning: (message) => logs.push(message),
      setFailed: (message) => logs.push(message),
      setOutput: () => {},
      summary: { addRaw: () => ({ write: async () => {} }) },
    };
    const entry = require(path.join(actions, file))[name];
    await entry({
      github: throwing(),
      core,
      sleep: async () => {},
      env: {
        OWNER: "fixture-owner",
        REPO: "fixture-repo",
        BRANCH: SYNC_BRANCH,
        BASE_SHA: "a".repeat(40),
        BASE_TREE: "b".repeat(40),
        PREPARED_TREE: "c".repeat(40),
        PR_NUMBER: "17",
        OPERATION: "created",
        HEAD_SHA: "d".repeat(40),
        HEAD_RETRY_SECONDS: "0",
      },
    }).catch((error) => {
      logs.push(
        `github-script prints a rejected error whole: ${util.inspect(error, { depth: null })}`,
      );
    });
    assert.ok(logs.length > 0, `${name} must report the failure`);
    assertQuiet(logs.join("\n"));
    assert.doesNotMatch(
      logs.join("\n"),
      /rejected error/u,
      `${name} must not reject`,
    );
  }
});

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

const richTarget = {
  addBaseFiles: (work) => {
    fs.writeFileSync(path.join(work, "run.sh"), "echo fixture\n");
    fs.writeFileSync(path.join(work, "becomes-link.txt"), "plain\n");
  },
  changeTarget: (target) => {
    fs.chmodSync(path.join(target, "run.sh"), 0o755);
    fs.rmSync(path.join(target, "becomes-link.txt"));
    fs.symlinkSync("managed.md", path.join(target, "becomes-link.txt"));
    fs.symlinkSync("retired-target", path.join(target, "added-link"));
    const sub = path.join(target, "vendor", "sub");
    fs.mkdirSync(sub, { recursive: true });
    git(sub, "init", "-q");
    git(
      sub,
      "-c",
      "user.email=fixture@example.com",
      "-c",
      "user.name=fixture",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "nested",
    );
    fs.mkdirSync(path.join(target, "dir with space"));
    fs.writeFileSync(
      path.join(target, "dir with space", "naïve café.txt"),
      "unicode\n",
    );
    fs.mkdirSync(path.join(target, "bulk"));
    for (let index = 0; index < 120; index += 1) {
      fs.writeFileSync(
        path.join(target, "bulk", `file-${index}.txt`),
        `${index}\n`,
      );
    }
  },
};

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

test("Check out target leaves Git LFS pointers unsmudged, as actions/checkout does with lfs: false", () =>
  withTempDir((root) => {
    const pointer =
      "version https://git-lfs.github.com/spec/v1\noid sha256:fixture\nsize 4\n";
    const driver = path.join(root, "lfs-standin-smudge.sh");
    const marker = path.join(root, "lfs-standin-smudge.seen");
    fs.writeFileSync(
      driver,
      [
        "#!/bin/sh",
        `printf 'skip=%s\\n' "$GIT_LFS_SKIP_SMUDGE" >> '${marker}'`,
        'if [ "$GIT_LFS_SKIP_SMUDGE" = 1 ]; then exec cat; fi',
        "cat > /dev/null",
        "echo downloaded",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const globalConfig = path.join(root, "lfs-standin.gitconfig");
    fs.writeFileSync(
      globalConfig,
      `[filter "lfs"]\n\tclean = cat\n\tsmudge = "${driver}"\n\trequired = true\n`,
    );
    const isolated = {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: globalConfig,
    };
    const saved = Object.fromEntries(
      Object.keys(isolated).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, isolated);
    try {
      makeTarget(root, (work) => {
        fs.appendFileSync(
          path.join(work, ".gitattributes"),
          "*.bin filter=lfs\n",
        );
        fs.writeFileSync(path.join(work, "asset.bin"), pointer);
      });
      const result = runCheckout(root);
      assert.equal(result.status, 0, result.log);
      assert.equal(fs.readFileSync(marker, "utf8"), "skip=1\n");
      assert.equal(
        fs.readFileSync(path.join(root, ".target", "asset.bin"), "utf8"),
        pointer,
      );
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }));
