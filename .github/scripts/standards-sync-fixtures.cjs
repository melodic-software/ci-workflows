"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const util = require("node:util");

const { turnOffMaintenance } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const repoRoot = path.join(__dirname, "..", "..");
const workflow = fs.readFileSync(
  path.join(repoRoot, ".github", "workflows", "sync-standards.yml"),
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
const preparedTreeScript = path.join(
  repoRoot,
  ".github",
  "actions",
  "build-sync-prepared-tree",
  "build.ts",
);

const FIXTURE_SUBJECT = "fixture: zebra quartz subject that must stay private";
const FIXTURE_BRANCH = "fixture-trunk-7c1d";
const FIXTURE_PATH = "fixture-private-notes.txt";
const FIXTURE_TOKEN = "ghs_fixtureTokenValue000000000000000000";
const FIXTURE_CONTENT = "walrus ledger line only the target holds";
const SYNC_BRANCH = "chore/standards-sync";

function steps(block) {
  return block.split(/\n(?= {6}- name: )/u).filter((step) => /^ {6}- name: /u.test(step));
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
      const action = fs.readFileSync(path.join(actionDir, "action.yml"), "utf8");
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

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeTarget(root, addBaseFiles = () => {}) {
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  git(work, "init", "-q", "-b", FIXTURE_BRANCH);
  turnOffMaintenance(path.join(work, ".git/config"));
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
      SYNC_TARGET_RETRY_DELAY_SECONDS: "0",
      ...extraEnv,
    },
  });
  return { ...result, log: `${result.stdout}${result.stderr}` };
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
  return fn(makeTemporaryDirectory("sync-quiet-log-"));
}

function prepareSync(root, { addBaseFiles, changeTarget = () => {} } = {}) {
  const { baseSha } = makeTarget(root, addBaseFiles);
  const gitSettings = path.join(root, "gitconfig");
  turnOffMaintenance(gitSettings);
  assert.equal(runCheckout(root, { GIT_CONFIG_GLOBAL: gitSettings }).status, 0);
  const target = path.join(root, ".target");
  fs.writeFileSync(path.join(target, FIXTURE_PATH), `${FIXTURE_CONTENT}\r\n`);
  fs.writeFileSync(path.join(target, "managed.md"), "synced\n");
  fs.rmSync(path.join(target, "retired.md"));
  changeTarget(target);
  const output = path.join(root, "prepared.output");
  const result = spawnSync(process.execPath, [preparedTreeScript], {
    cwd: target,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_INDEX_FILE: path.join(root, "prepared.index"),
      GITHUB_OUTPUT: output,
    },
  });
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

function octokitShapedErrorCarryingTargetContent(args) {
  return Object.assign(
    new Error(`Server Error: ${FIXTURE_SUBJECT} at ${FIXTURE_BRANCH} in ${FIXTURE_PATH}`),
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
  updateRefError,
  deleteRefError,
  closeError,
  openPulls,
  queueStates = [],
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
    new Error(`Validation Failed: A pull request already exists for fixture-owner:${SYNC_BRANCH}.`),
    { status: 422 },
  );
  const github = {
    rest: {
      git: {
        getRef: record("getRef", () => {
          const reads = calls.filter((call) => call.name === "getRef").length;
          const sha = reads > 1 && refAfterRead !== undefined ? refAfterRead : branchHead;
          if (!sha) throw notFound;
          return { object: { sha } };
        }),
        getCommit: record("getCommit", headCommit),
        createCommit: record("createCommit", {
          sha: "c".repeat(40),
          verification: { verified: true },
        }),
        createRef: record("createRef", {}),
        updateRef: record("updateRef", updateRefError ?? {}),
        deleteRef: record("deleteRef", deleteRefError ?? {}),
      },
      pulls: {
        create: record(
          "pulls.create",
          prExists ? alreadyExists : { number: 41, html_url: "https://example.test/pull/41" },
        ),
        list: record(
          "pulls.list",
          openPulls ?? [
            {
              number: 17,
              head: {
                label: `fixture-owner:${SYNC_BRANCH}`,
                repo: { full_name: "fixture-owner/fixture-repo" },
              },
            },
          ],
        ),
        update: record(
          "pulls.update",
          closeError ?? { number: 17, html_url: "https://example.test/pull/17" },
        ),
      },
      repos: { get: record("repos.get", { default_branch: FIXTURE_BRANCH }) },
      issues: { addLabels: record("addLabels", []) },
    },
    paginate: async (fn, args) => (await fn(args)).data,
    graphql: async (query, args) => {
      calls.push({ name: "graphql", args });
      if (queueStates instanceof Error) throw queueStates;
      const isQueried = ([field]) => new RegExp(`\\b${field}\\b`, "u").test(query);
      const nodes = queueStates
        .filter((pull) => args.states.includes(pull.state))
        .map((pull) => Object.fromEntries(Object.entries(pull).filter(isQueried)));
      return { repository: { pullRequests: { nodes } } };
    },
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

function blobAncestor(cwd, treeSha, entryPath, knownTypes) {
  const parts = entryPath.split("/");
  for (let depth = 1; depth < parts.length; depth += 1) {
    const prefix = parts.slice(0, depth).join("/");
    if (!knownTypes.has(prefix)) {
      const result = spawnSync("git", ["cat-file", "-t", `${treeSha}:${prefix}`], {
        cwd,
        encoding: "utf8",
      });
      knownTypes.set(prefix, result.status === 0 ? result.stdout.trim() : null);
    }
    if (knownTypes.get(prefix) === "blob") return prefix;
  }
  return null;
}

function writeBlob(cwd, input) {
  return execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd,
    input,
    encoding: "utf8",
  }).trim();
}

function buildTreeLikeTheApi(cwd, root, { base_tree, tree }) {
  const knownTypes = new Map();
  for (const entry of tree) {
    if (VALID_TREE_ENTRY[entry.mode] !== entry.type) {
      throw Object.assign(new Error("Validation Failed"), { status: 422 });
    }
    if ((entry.sha === undefined) === (entry.content === undefined)) {
      throw Object.assign(new Error("Use either tree.sha or content"), { status: 422 });
    }
    const ancestor = blobAncestor(cwd, base_tree, entry.path, knownTypes);
    const ancestorDeletedHere = tree.some((other) => other.sha === null && other.path === ancestor);
    if (ancestor !== null && (entry.sha === null || !ancestorDeletedHere)) {
      throw Object.assign(new Error("GitRPC::BadObjectState"), { status: 422 });
    }
  }
  const env = { ...process.env, GIT_INDEX_FILE: path.join(root, "api.index") };
  execFileSync("git", ["read-tree", base_tree], { cwd, env });
  const records = tree.map((entry) =>
    entry.sha === null
      ? `0 ${"0".repeat(40)}\t${entry.path}\0`
      : `${entry.mode} ${entry.sha ?? writeBlob(cwd, entry.content)}\t${entry.path}\0`,
  );
  execFileSync("git", ["update-index", "-z", "--index-info"], {
    cwd,
    env,
    input: records.join(""),
  });
  return execFileSync("git", ["write-tree"], { cwd, env, encoding: "utf8" }).trim();
}

function limitFirstCallOfEachMethod(fake) {
  for (const [group, methods] of Object.entries(fake.github.rest)) {
    for (const [method, fn] of Object.entries(methods)) {
      let limited = false;
      methods[method] = async (args) => {
        if (limited) return fn(args);
        limited = true;
        fake.calls.push({ name: `limited ${group}.${method}`, args });
        const status = method.length % 2 === 0 ? 429 : 403;
        throw Object.assign(
          new Error(`You have exceeded a secondary rate limit. ${FIXTURE_CONTENT}`),
          {
            status,
            request: { body: JSON.stringify({ ...args, note: FIXTURE_CONTENT }) },
            response: { status, headers: { "retry-after": "2" } },
          },
        );
      };
    }
  }
}

const PUBLISH_TIME = 1_800_000_000_000;

async function runPublish(root, prepared, fake, options = {}) {
  const {
    body = "Fixture body.\n",
    env: envOverrides = {},
    now = () => PUBLISH_TIME,
    rateLimitFirstCall = false,
  } = options;
  const bodyPath = path.join(root, "body.md");
  fs.writeFileSync(bodyPath, body);
  const logs = [];
  const sleeps = [];
  const outputs = {};
  const core = {
    info: (message) => logs.push(message),
    warning: (message) => logs.push(`warning: ${message}`),
    setFailed: (message) => logs.push(`failed: ${message}`),
    setOutput: (key, value) => {
      outputs[key] = value;
    },
    summary: {
      addRaw: (text) => {
        logs.push(`summary: ${text}`);
        return core.summary;
      },
      write: async () => {},
    },
  };
  fake.github.rest.git.createBlob = async (args) => {
    fake.calls.push({ name: "createBlob", args });
    if (fake.failAt === "createBlob") throw octokitShapedErrorCarryingTargetContent(args);
    const sha = writeBlob(prepared.target, Buffer.from(args.content, "base64"));
    return { data: { sha } };
  };
  fake.github.rest.git.createTree = async (args) => {
    fake.calls.push({ name: "createTree", args });
    const planned = fake.treeErrors?.shift();
    if (planned) throw planned;
    if (fake.failAt === "createTree") throw octokitShapedErrorCarryingTargetContent(args);
    const sha = fake.apiTree ?? buildTreeLikeTheApi(prepared.target, root, args);
    return { data: { sha } };
  };
  if (rateLimitFirstCall) limitFirstCallOfEachMethod(fake);
  const { publishSyncPr } = require(publishModule);
  await publishSyncPr({
    github: fake.github,
    core,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now,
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
  return { logs: logs.join("\n"), outputs, calls: fake.calls, sleeps };
}

const callNames = (calls) => calls.map((call) => call.name);

const preparedRoots = new Map();

function preparedCopy(fixture) {
  if (!preparedRoots.has(fixture)) {
    const source = makeTemporaryDirectory("sync-quiet-log-");
    preparedRoots.set(fixture, { source, prepared: prepareSync(source, fixture) });
  }
  const { source, prepared } = preparedRoots.get(fixture);
  const root = makeTemporaryDirectory("sync-quiet-log-");
  fs.cpSync(source, root, { recursive: true, verbatimSymlinks: true });
  return { root, prepared: { ...structuredClone(prepared), target: path.join(root, ".target") } };
}

async function withPrepared(fn, fixture) {
  const { root, prepared } = preparedCopy(fixture);
  return await fn(root, prepared);
}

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
    turnOffMaintenance(path.join(sub, ".git/config"));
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
    fs.writeFileSync(path.join(target, "dir with space", "naïve café.txt"), "unicode\n");
    fs.mkdirSync(path.join(target, "bulk"));
    for (let index = 0; index < 120; index += 1) {
      fs.writeFileSync(path.join(target, "bulk", `file-${index}.txt`), `${index}\n`);
    }
  },
};

module.exports = {
  repoRoot,
  syncJob,
  FIXTURE_BRANCH,
  FIXTURE_PATH,
  FIXTURE_TOKEN,
  FIXTURE_CONTENT,
  PUBLISH_TIME,
  SYNC_BRANCH,
  steps,
  runBlocks,
  unreviewedUses,
  git,
  makeTarget,
  runCheckout,
  assertQuiet,
  withTempDir,
  prepareSync,
  octokitShapedErrorCarryingTargetContent,
  fakeGithub,
  runPublish,
  callNames,
  preparedCopy,
  withPrepared,
  richTarget,
};
