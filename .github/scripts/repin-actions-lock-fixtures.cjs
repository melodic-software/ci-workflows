"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { compareCodeUnits } = require("#automation-core/types");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { NO_GIT_CONFIG } = require("./git-fixtures.cjs");
const {
  renderLock,
  simulateGhActionsLock,
  simulateGitHubApi,
  writeProgram,
} = require("./repin-actions-lock-simulators.cjs");

const actionsDir = path.join(__dirname, "..", "actions");
const relockScript = path.join(actionsDir, "repin-actions-lock", "relock.sh");
const lockChanges = path.join(actionsDir, "repin-actions-lock", "lock-changes.cjs");
const officialTags = path.join(actionsDir, "repin-actions-lock", "official-tags.cjs");

const LOCK = ".github/workflows/actions.lock";
const WORKFLOW = ".github/workflows/bump.yml";
const CI = "melodic-software/ci-workflows@main";
const CI_REPOSITORY = "melodic-software/ci-workflows";
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const SETUP = `actions/setup-python@${"a".repeat(40)}`;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const published = (age, rest = {}) => ({
  published_at: new Date(Date.now() - age).toISOString(),
  ...rest,
});
const checked = (age) => [new Date(Date.now() - age).toISOString()];
const RELEASES = {
  "actions/checkout v7.0.1": published(3 * DAY + MINUTE),
  "anthropics/claude-code-action v1": published(400 * DAY),
  "anthropics/claude-code-action v1.0.298": published(MINUTE),
  "github/codeql-action v4.39.7": published(3 * DAY + MINUTE),
  "some/action v1.2.3": published(90 * DAY),
};

const actionFile = (uses) =>
  `runs:\n  using: composite\n  steps:\n${uses.map((key) => `    - uses: ${key}\n`).join("")}`;

const ciDeclares = (uses) => ({
  actionFiles: { [CI.split("@")[0]]: actionFile(uses) },
});

function simulatedApi(
  dir,
  apiLog,
  { releases, repositories, runs, compares, actionFiles, branches } = {},
) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  writeProgram(path.join(bin, "curl"), simulateGitHubApi);
  fs.writeFileSync(apiLog, "");
  return {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    API_LOG: apiLog,
    GITHUB_API: JSON.stringify({
      releases: { ...RELEASES, ...releases },
      repositories: repositories ?? {},
      compares: compares ?? {},
      actionFiles: actionFiles ?? {},
      branches: branches ?? {},
      runs: {
        "actions/checkout": checked(30 * DAY),
        "github/codeql-action": checked(30 * DAY),
        ...runs,
      },
    }),
  };
}

const COMMITTED = {
  workflows: { [WORKFLOW]: ["actions/checkout@v7", CI] },
  dependencies: {
    "actions/checkout@v7": { commit: OLD },
    [CI]: { commit: OLD, uses: [SETUP] },
    [SETUP]: { commit: "a".repeat(40) },
  },
};

const UPSTREAM = {
  "actions/checkout@v7": { commit: NEW },
  [CI]: { commit: NEW, uses: [SETUP] },
  [SETUP]: { commit: "a".repeat(40) },
};

function writeTarget(
  dir,
  {
    committed = COMMITTED,
    locked = true,
    quoted = true,
    appended = "",
    files = {},
    linkOutside,
    linkedDirs = {},
    steps = [],
  },
) {
  const target = path.join(dir, "target");
  fs.mkdirSync(path.join(target, ".github", "workflows"), { recursive: true });
  const write = (file, text) => fs.writeFileSync(path.join(target, file), text, "utf8");
  write(
    WORKFLOW,
    [
      "jobs:",
      "  bump:",
      "    steps:",
      "      - uses: actions/checkout@v7",
      "      - name: Bump",
      "        uses: melodic-software/ci-workflows/.github/actions/bump-versions@main",
      ...steps.map((uses) => `      - uses: ${uses}`),
      "",
    ].join("\n"),
  );
  write(
    ".github/workflows/not-locked.yml",
    "jobs:\n  a:\n    steps:\n      - uses: actions/setup-node@v7\n",
  );
  for (const [file, text] of Object.entries(files)) write(file, text);
  const rendered = renderLock(committed);
  const before = (quoted ? rendered : rendered.replaceAll("'", "")) + appended;
  const outside = path.join(dir, "outside");
  fs.writeFileSync(outside, linkOutside === LOCK ? before : "untouched");
  if (linkOutside) fs.symlinkSync(outside, path.join(target, linkOutside));
  for (const [link, text] of Object.entries(linkedDirs)) {
    const real = fs.mkdtempSync(path.join(dir, "linked-"));
    fs.writeFileSync(path.join(real, "action.yml"), text);
    fs.mkdirSync(path.dirname(path.join(target, link)), { recursive: true });
    fs.symlinkSync(real, path.join(target, link));
  }
  if (locked && linkOutside !== LOCK) write(LOCK, before);
  return { target, outside, before };
}

function advance(t, options = {}) {
  const {
    upstream = UPSTREAM,
    upstreamFromFirstReadOf,
    failVerifyCall,
    failVerifyFinding,
    driftOn,
    locked = true,
    files = {},
    showDetails = false,
    policy,
    rewritten = {},
    incomplete = [],
    nestedUses = {},
    releases,
    repositories,
    runs,
    compares,
    actionFiles = {},
    branches,
    failOfficialCommand,
    managedWorkflows = [],
    retiredWorkflows = [],
  } = options;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "advance-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { target, outside, before } = writeTarget(dir, options);
  const inode = locked && fs.statSync(path.join(target, LOCK)).ino;

  const binary = path.join(dir, "gh-actions-lock");
  writeProgram(binary, simulateGhActionsLock);
  const log = path.join(dir, "calls.log");
  const apiLog = path.join(dir, "api.log");
  const output = path.join(dir, "output");
  fs.writeFileSync(log, "");
  fs.writeFileSync(output, "");
  const preload = path.join(dir, "fail-official-command.cjs");
  fs.writeFileSync(
    preload,
    `if (process.argv[1]?.endsWith("official-tags.cjs") && process.argv[2] === ${JSON.stringify(failOfficialCommand ?? null)}) process.exit(1);\n`,
  );
  const result = spawnSync("bash", [relockScript], {
    cwd: target,
    encoding: "utf8",
    env: {
      ...process.env,
      ...simulatedApi(dir, apiLog, {
        releases,
        repositories,
        runs,
        compares,
        actionFiles: {
          [`${CI_REPOSITORY}/.github/actions/bump-versions`]: actionFile(upstream[CI]?.uses ?? []),
          ...(Object.values(files).some((text) => text.includes(`uses: ${CI}`))
            ? { [`${CI_REPOSITORY}/`]: actionFile(upstream[CI]?.uses ?? []) }
            : {}),
          ...Object.fromEntries(
            Object.entries(nestedUses).map(([action, uses]) => [action, actionFile(uses)]),
          ),
          ...actionFiles,
        },
        branches,
      }),
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: dir,
      RELOCK_LOCK_BIN: binary,
      RELOCK_SHOW_DETAILS: String(showDetails),
      RELOCK_OFFICIAL_POLICY: policy ?? "",
      RELOCK_MANAGED_WORKFLOWS: managedWorkflows.join("\n"),
      RELOCK_RETIRED_WORKFLOWS: retiredWorkflows.join("\n"),
      ...(failOfficialCommand ? { NODE_OPTIONS: `--require ${preload}` } : {}),
      ...GITHUB_ENV,
      SIMULATION: JSON.stringify({
        upstream,
        upstreamFromFirstReadOf,
        failVerifyCall,
        failVerifyFinding,
        driftOn,
        rewritten,
        incomplete,
        nestedUses,
        log,
      }),
    },
  });
  const lockFile = path.join(target, LOCK);
  return {
    ...result,
    dir,
    replaced: locked && fs.statSync(lockFile).ino !== inode,
    outside: fs.readFileSync(outside, "utf8"),
    before,
    after: fs.existsSync(lockFile) ? fs.readFileSync(lockFile, "utf8") : null,
    calls: fs.readFileSync(log, "utf8"),
    api: fs.readFileSync(apiLog, "utf8").split("\n").filter(Boolean),
    output: fs.readFileSync(output, "utf8"),
    workflow: fs.readFileSync(path.join(target, WORKFLOW), "utf8"),
  };
}

function assertBlocked(result, message) {
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, message);
  assert.equal(result.after, result.before);
  assert.doesNotMatch(result.output, /changed=true/u);
}

const github = makeTemporaryDirectory("advance-lock-github-");
const GITHUB_ENV = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.${github}/.insteadOf`,
  GIT_CONFIG_VALUE_0: "https://github.com/",
};
const commits = {};

function publish(repository, tags) {
  const dir = path.join(github, `${repository}.git`);
  const git = (...args) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        ...NO_GIT_CONFIG,
        GIT_AUTHOR_NAME: "fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  fs.mkdirSync(dir, { recursive: true });
  git("init", "--quiet", "--bare");
  const tree = git("hash-object", "-w", "-t", "tree", "/dev/null");
  const commit = git("commit-tree", tree, "-m", repository);
  for (const [tag, annotated] of Object.entries(tags)) {
    if (annotated) git("tag", "-a", "-m", tag, tag, commit);
    else git("update-ref", `refs/tags/${tag}`, commit);
  }
  commits[repository] = commit;
}

const PINNED = "d".repeat(40);
publish("actions/checkout", {
  v7: false,
  "v7.0.1": false,
  [PINNED]: false,
  trunk: false,
  "releases/v8": false,
});
publish("anthropics/claude-code-action", { v1: true, "v1.0.298": true });
publish("github/codeql-action", { v4: true, "v4.39.7": true });
publish("some/action", { v1: false, "v1.2.3": false });
publish("actions/foo", { v1: false });

const CHECKOUT = "actions/checkout@v7";
const CLAUDE = "anthropics/claude-code-action@v1";
const CODEQL = "github/codeql-action@v4";
const UNREADABLE = "anthropics/absent@v1";
const THIRD = "some/action@v1";
const FOO = "actions/foo@v1";

function writePolicy(tiers = {}) {
  const file = path.join(makeTemporaryDirectory("advance-policy-"), "p.json");
  const rated = {
    actions: "auto",
    anthropics: "auto",
    github: "auto",
    some: "auto",
    ...tiers,
  };
  fs.writeFileSync(
    file,
    JSON.stringify({
      cooldownDays: { own: 0, patch: 3, minor: 3, major: 7 },
      fastTrack: { "github-actions": ["anthropics/*"] },
      autoMerge: {
        publishers: Object.fromEntries(
          Object.entries(rated).map(([owner, tier]) => [`${owner}/*`, { tier }]),
        ),
      },
    }),
  );
  return file;
}
const POLICY = writePolicy();

function officialLock(commitsByKey, uses = {}) {
  const dependencies = Object.fromEntries(
    Object.entries({ [CI]: OLD, [CHECKOUT]: OLD, ...commitsByKey })
      .filter(([, commit]) => commit)
      .map(([key, commit]) => [key, { commit, uses: uses[key] }]),
  );
  const held = new Set(Object.values(uses).flat());
  const keys = Object.keys(dependencies).filter((key) => !held.has(key));
  return {
    workflows: { [WORKFLOW]: keys.sort(compareCodeUnits) },
    dependencies,
  };
}

const MOVED = {
  [CI]: { commit: NEW },
  [CHECKOUT]: { commit: commits["actions/checkout"] },
  [CLAUDE]: { commit: commits["anthropics/claude-code-action"] },
  [CODEQL]: { commit: commits["github/codeql-action"] },
  [THIRD]: { commit: commits["some/action"] },
};

function advanceOfficial(t, commitsByKey = {}, options = {}) {
  const { uses, ...rest } = options;
  const committed = officialLock(commitsByKey, uses);
  return advance(t, {
    committed,
    upstream: MOVED,
    policy: POLICY,
    steps: committed.workflows[WORKFLOW].filter((key) => ![CI, CHECKOUT].includes(key)),
    ...rest,
  });
}

module.exports = {
  lockChanges,
  officialTags,
  LOCK,
  WORKFLOW,
  CI,
  OLD,
  NEW,
  SETUP,
  renderLock,
  MINUTE,
  DAY,
  published,
  checked,
  actionFile,
  ciDeclares,
  simulatedApi,
  COMMITTED,
  UPSTREAM,
  advance,
  assertBlocked,
  GITHUB_ENV,
  commits,
  PINNED,
  CHECKOUT,
  CLAUDE,
  CODEQL,
  UNREADABLE,
  THIRD,
  FOO,
  writePolicy,
  POLICY,
  officialLock,
  MOVED,
  advanceOfficial,
};
