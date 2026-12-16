"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const actionsDir = path.join(__dirname, "..", "actions");
const relockScript = path.join(actionsDir, "repin-actions-lock", "relock.sh");
const lockChanges = path.join(
  actionsDir,
  "repin-actions-lock",
  "lock-changes.cjs",
);
const officialTags = path.join(
  actionsDir,
  "repin-actions-lock",
  "official-tags.cjs",
);

const LOCK = ".github/workflows/actions.lock";
const WORKFLOW = ".github/workflows/bump.yml";
const CI = "melodic-software/ci-workflows@main";
const CI_REPOSITORY = "melodic-software/ci-workflows";
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const SETUP = `actions/setup-python@${"a".repeat(40)}`;

function renderLock({ workflows, dependencies }) {
  const lines = ["version: 'v0.0.3'", "workflows:"];
  for (const [file, keys] of Object.entries(workflows)) {
    lines.push(`    '${file}':`, ...keys.map((key) => `        - '${key}'`));
  }
  lines.push("dependencies:");
  for (const key of Object.keys(dependencies).sort()) {
    const { commit, uses = [] } = dependencies[key];
    lines.push(
      `    '${key}':`,
      `        ref: '${key.split("@")[1]}'`,
      `        commit: 'sha1-${commit}'`,
      "        repo_id: 7",
    );
    if (uses.length > 0) {
      lines.push(
        "        uses:",
        ...uses.map((use) => `            - '${use}'`),
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function simulateGhActionsLock() {
  const fs = require("node:fs");
  const { renderLock, upstream, failVerifyCall, driftOn, rewritten, log } =
    JSON.parse(process.env.SIMULATION);
  const render = new Function(`return (${renderLock})`)();
  const { parseWorkflow } = require(process.env.SIMULATION_PARSER);
  const args = process.argv.slice(2);
  fs.appendFileSync(log, `${args.join(" ")}\n`);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  const lockPath = ".github/workflows/actions.lock";
  const lock = parseWorkflow(fs.readFileSync(lockPath, "utf8"));
  const dependencies = {};
  for (const [key, entry] of Object.entries(lock.dependencies ?? {})) {
    dependencies[key] = { commit: entry.commit.slice(5), uses: entry.uses };
  }
  const paths = args.filter((arg) => !arg.startsWith("--"));
  const scanned = paths.length
    ? paths
    : fs
        .readdirSync(".github/workflows")
        .filter((name) => name.endsWith(".yml"))
        .map((name) => `.github/workflows/${name}`);
  if (!args.some((arg) => arg.startsWith("--json"))) {
    console.log(scanned.join("\n"));
  }
  const used = (file) =>
    [
      ...fs
        .readFileSync(file, "utf8")
        .matchAll(/^\s*(?:- )?uses:\s+([^/\s]+\/[^/@\s]+)[^@\s]*@(\S+)/gmu),
    ].map(([, repo, ref]) => `${repo}@${ref}`);
  const reached = new Set(scanned.flatMap(used));
  for (const key of reached) {
    for (const use of dependencies[key]?.uses ?? []) reached.add(use);
  }
  const findings = Object.entries(rewritten)
    .filter(([key]) => reached.has(key) && dependencies[key])
    .map(([dependency, category]) => ({
      category,
      severity: "error",
      dependency,
    }));
  const report = (found) => {
    if (args.some((arg) => arg.startsWith("--json"))) {
      fs.writeSync(1, JSON.stringify({ findings: found }));
    }
  };
  if (args.includes("--verify-local")) {
    process.exit([...reached].every((key) => dependencies[key]) ? 0 : 1);
  }
  if (findings.length > 0) {
    report(findings);
    process.exit(1);
  }
  if (args.includes("--verify")) {
    const call = calls.filter((line) => line.startsWith("--verify")).length;
    const missing = scanned.flatMap(used).filter((key) => !dependencies[key]);
    const failed = call === failVerifyCall || missing.length > 0;
    report(
      failed
        ? [{ category: "not-pinned", severity: "error", workflow: scanned[0] }]
        : [],
    );
    process.exit(failed ? 1 : 0);
  }
  const workflows = { ...lock.workflows };
  for (const file of scanned) workflows[file] = [...new Set(used(file))].sort();
  const kept = {};
  const keep = (key) => {
    if (kept[key]) return;
    const live = args.includes("--relock") || key === driftOn;
    kept[key] = live ? upstream[key] : (dependencies[key] ?? upstream[key]);
    for (const use of kept[key].uses ?? []) keep(use);
  };
  for (const key of Object.values(workflows).flat()) keep(key);
  fs.writeFileSync(
    `${lockPath}.tmp`,
    render({ workflows, dependencies: kept }),
  );
  fs.renameSync(`${lockPath}.tmp`, lockPath);
}

function simulateGitHubApi() {
  const fs = require("node:fs");
  const url = process.argv.at(-1);
  fs.appendFileSync(process.env.API_LOG, `${url}\n`);
  if (!process.argv.includes("--path-as-is")) {
    fs.appendFileSync(process.env.API_LOG, "curl may normalize the path\n");
  }
  const { releases, repositories, runs, compares, actionFiles, branches } =
    JSON.parse(process.env.GITHUB_API);
  const reply = (value, found) => {
    if (value === "down") process.exit(28);
    if (value === "moved")
      return process.stdout.write('{"message":"Moved"}\n301');
    process.stdout.write(
      found ? `${JSON.stringify(found)}\n200` : '{"message":"Not Found"}\n404',
    );
  };
  const api = "https://api.github.com/repos/";
  const release = /^(.+?\/.+?)\/releases\/tags\/(.+)$/u.exec(
    url.slice(api.length),
  );
  const checks = /^(.+?\/.+?)\/actions\/runs\?head_sha=([0-9a-f]{40})&/u.exec(
    url.slice(api.length),
  );
  if (release) {
    const [, repository, tag] = release;
    const value = releases[`${repository} ${decodeURIComponent(tag)}`];
    const tries = fs
      .readFileSync(process.env.API_LOG, "utf8")
      .split("\n")
      .filter((line) => line === url).length;
    if (value?.failing >= tries) {
      return process.stdout.write('{"message":"Bad Gateway"}\n502');
    }
    return reply(
      value,
      value && { tag_name: decodeURIComponent(tag), ...value },
    );
  }
  const path = url.slice(api.length);
  const compare = /^(.+?\/.+?)\/compare\/(.+?)\.\.\.(.+?)\?per_page=1$/u.exec(
    path,
  );
  if (compare) {
    const [, repository, base, head] = compare.map(decodeURIComponent);
    const value =
      compares[`${repository} ${base}...${head}`] ?? compares[repository];
    return reply(value, { status: value ?? "ahead" });
  }
  const refs = /^(.+?\/.+?)\/git\/matching-refs\/heads\/releases\/$/u.exec(
    path,
  );
  if (refs) {
    return reply(
      null,
      Object.keys(branches[refs[1]] ?? {}).map((name) => ({
        ref: `refs/heads/${name}`,
      })),
    );
  }
  const branch = /^(.+?\/.+?)\/branches\/(.+)$/u.exec(path);
  if (branch) {
    const [, repository, name] = branch;
    const known = branches[repository]?.[decodeURIComponent(name)];
    return reply(null, known !== undefined && { protected: known });
  }
  const file =
    /^(.+?\/.+?)\/contents\/(?:(.+)\/)?(action\.ya?ml)\?ref=([0-9a-f]{40})$/u.exec(
      path,
    );
  if (file) {
    const [, repository, dir, name, commit] = file;
    const text =
      actionFiles[`${repository}/${decodeURIComponent(dir ?? "")}`] ??
      actionFiles[`${repository} ${commit}`] ??
      actionFiles[repository] ??
      "runs:\n  using: node24\n";
    return reply(
      null,
      name === "action.yml" && {
        content: Buffer.from(text).toString("base64"),
      },
    );
  }
  if (checks) {
    const [, repository, commit] = checks;
    const value = runs[`${repository} ${commit}`] ?? runs[repository] ?? [];
    if (value === "down") process.exit(28);
    const page = Number(/[?&]page=(\d+)/u.exec(url)[1]);
    const shown = value.slice((page - 1) * 100, page * 100);
    return reply(null, {
      total_count: value.length,
      workflow_runs: shown.map((run) =>
        typeof run === "string"
          ? {
              created_at: run,
              event: "push",
              head_branch: "main",
              head_repository: { id: repositories[repository]?.id ?? 7 },
            }
          : run,
      ),
    });
  }
  const repository = url.slice(api.length);
  const value = repositories[repository];
  reply(value, {
    id: 7,
    owner: { id: 3 },
    default_branch: "main",
    ...(value ?? {}),
  });
}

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
  fs.writeFileSync(
    path.join(bin, "curl"),
    `#!${process.execPath}\n(${simulateGitHubApi.toString()})();\n`,
    { mode: 0o755 },
  );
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

function advance(
  t,
  {
    committed = COMMITTED,
    upstream = UPSTREAM,
    failVerifyCall,
    driftOn,
    locked = true,
    quoted = true,
    appended = "",
    files = {},
    linkOutside,
    linkedDirs = {},
    showDetails = false,
    steps = [],
    policy,
    rewritten = {},
    releases = {},
    repositories = {},
    runs = {},
    compares = {},
    actionFiles = {},
    branches = {},
    failOfficialCommand,
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "advance-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "target");
  fs.mkdirSync(path.join(target, ".github", "workflows"), { recursive: true });
  const write = (file, text) =>
    fs.writeFileSync(path.join(target, file), text, "utf8");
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

  const inode = locked && fs.statSync(path.join(target, LOCK)).ino;

  const binary = path.join(dir, "gh-actions-lock");
  fs.writeFileSync(
    binary,
    `#!${process.execPath}\n(${simulateGhActionsLock.toString()})();\n`,
    { mode: 0o755 },
  );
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
          [`${CI_REPOSITORY}/.github/actions/bump-versions`]: actionFile(
            upstream[CI]?.uses ?? [],
          ),
          ...(Object.values(files).some((text) => text.includes(`uses: ${CI}`))
            ? { [`${CI_REPOSITORY}/`]: actionFile(upstream[CI]?.uses ?? []) }
            : {}),
          ...actionFiles,
        },
        branches,
      }),
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: dir,
      RELOCK_LOCK_BIN: binary,
      RELOCK_SHOW_DETAILS: String(showDetails),
      RELOCK_OFFICIAL_POLICY: policy ?? "",
      ...(failOfficialCommand ? { NODE_OPTIONS: `--require ${preload}` } : {}),
      ...GITHUB_ENV,
      SIMULATION: JSON.stringify({
        renderLock: renderLock.toString(),
        upstream,
        failVerifyCall,
        driftOn,
        rewritten,
        log,
      }),
      SIMULATION_PARSER: path.join(__dirname, "workflow-yaml.cjs"),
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

test("a moved ci-workflows main advances while a moved third-party tag keeps its commit", (t) => {
  const result = advance(t);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.replaced, "a rename leaves the whole old or new lock");
  assert.deepEqual(
    fs
      .readdirSync(path.join(result.dir, "target", ".github", "workflows"))
      .filter((name) => name.startsWith("actions.lock.")),
    [],
  );
  assert.equal(
    result.after,
    renderLock({
      ...COMMITTED,
      dependencies: {
        ...COMMITTED.dependencies,
        [CI]: { commit: NEW, uses: [SETUP] },
      },
    }),
  );
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
  assert.match(result.workflow, /^ {8}uses: melodic-software/mu);
});

test("a target file name that splits into a sed option runs nothing", (t) => {
  const result = advance(t, {
    files: {
      "a\n-e1e cd ..;cd ..;touch injected #.yml": `uses: ${CI}\n`,
    },
  });
  assert.ok(!fs.existsSync(path.join(result.dir, "injected")));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
});

test("a symlink the target plants where the tool writes is not followed", (t) => {
  const result = advance(t, { linkOutside: `${LOCK}.tmp` });
  assert.equal(result.outside, "untouched");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
});

test("a lock that is a symlink blocks the change", (t) => {
  const result = advance(t, { linkOutside: LOCK });
  assertBlocked(result, /reached through a symlink/u);
  assert.equal(result.outside, result.before);
});

test("the log names a target's workflows and actions only on request", (t) => {
  for (const options of [
    {},
    { failVerifyCall: 1 },
    { driftOn: "actions/checkout@v7" },
  ]) {
    const named = (showDetails) => {
      const { stdout, stderr } = advance(t, { ...options, showDetails });
      return /bump\.yml|actions\/checkout/u.test(stdout + stderr);
    };
    assert.equal(named(false), false, JSON.stringify(options));
    assert.equal(named(true), true, JSON.stringify(options));
  }
});

test("a lock without a ci-workflows entry stays byte-identical and never runs the tool", (t) => {
  const result = advance(t, {
    committed: {
      workflows: { [WORKFLOW]: ["actions/checkout@v7"] },
      dependencies: { "actions/checkout@v7": { commit: OLD } },
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.after, result.before);
  assert.equal(result.calls, "");
  assert.equal(result.output, "changed=false\n");
});

test("a ci-workflows entry in a lock layout it cannot read blocks instead of passing as current", (t) => {
  const result = advance(t, { quoted: false });
  assertBlocked(result, /not one gh-actions-lock writes/u);
  assert.equal(result.calls, "");
});

test("a lock that names a file outside .github/workflows blocks before the tool opens it", (t) => {
  const outside = `${"../".repeat(3)}x/.github/workflows/y.yml`;
  const naming = (...names) => ({
    committed: {
      ...COMMITTED,
      workflows: {
        ...Object.fromEntries(names.map((name) => [name, []])),
        ...COMMITTED.workflows,
      },
    },
  });
  for (const options of [
    { appended: `---\nworkflows:\n    '${outside}': []\n` },
    ...[outside, "/dev/zero", ".github/workflows/../y.yml"].map((name) =>
      naming(name),
    ),
    naming("", "/dev/zero"),
  ]) {
    const result = advance(t, options);
    assertBlocked(result, /outside \.github\/workflows/u);
    assert.equal(result.calls, "");
  }
});

test("a target without a lock gets none", (t) => {
  const result = advance(t, { locked: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.after, null);
  assert.equal(result.output, "changed=false\n");
});

test("a lock already at ci-workflows main reports no change", (t) => {
  const result = advance(t, {
    upstream: { ...UPSTREAM, [CI]: COMMITTED.dependencies[CI] },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.after, result.before);
  assert.equal(result.output, "changed=false\n");
});

test("a committed lock that does not verify blocks the change", (t) => {
  assertBlocked(
    advance(t, { failVerifyCall: 1 }),
    /the committed lock does not verify/u,
  );
});

test("an advanced lock that does not verify blocks the change", (t) => {
  assertBlocked(
    advance(t, { failVerifyCall: 2 }),
    /the advanced lock does not verify/u,
  );
});

test("a tool that moves a third-party tag itself blocks the change, named", (t) => {
  assertBlocked(
    advance(t, { driftOn: "actions/checkout@v7", showDetails: true }),
    new RegExp(`actions/checkout@v7: sha1-${OLD} -> sha1-${NEW}`, "u"),
  );
});

test("a third-party tag that ci-workflows starts to use blocks the change, named", (t) => {
  assertBlocked(
    advance(t, {
      showDetails: true,
      upstream: {
        ...UPSTREAM,
        [CI]: { commit: NEW, uses: ["some/action@v1"] },
        "some/action@v1": { commit: NEW },
      },
    }),
    new RegExp(`some/action@v1: absent -> sha1-${NEW}`, "u"),
  );
});

test("ci-workflows moving from one full-SHA pin to another passes", (t) => {
  const next = `actions/setup-python@${"b".repeat(40)}`;
  const result = advance(t, {
    upstream: {
      ...UPSTREAM,
      [CI]: { commit: NEW, uses: [next] },
      [next]: { commit: "b".repeat(40) },
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.after.includes(next), result.after);
  assert.ok(!result.after.includes(SETUP), result.after);
});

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
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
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
          Object.entries(rated).map(([owner, tier]) => [
            `${owner}/*`,
            { tier },
          ]),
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
  return { workflows: { [WORKFLOW]: keys.sort() }, dependencies };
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
    steps: committed.workflows[WORKFLOW].filter(
      (key) => ![CI, CHECKOUT].includes(key),
    ),
    ...rest,
  });
}

test("an official action whose tag moved advances to the tag's commit, lightweight or annotated", (t) => {
  const result = advanceOfficial(t, { [CLAUDE]: OLD });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock({
        [CI]: NEW,
        [CHECKOUT]: commits["actions/checkout"],
        [CLAUDE]: commits["anthropics/claude-code-action"],
      }),
    ),
  );
  assert.equal(
    result.output,
    "changed=true\nci-workflows-advanced=true\nofficial-advanced=true\n",
  );
});

test("an advanced lock whose kinds cannot be read fails the step and reports only that it changed", (t) => {
  const result = advanceOfficial(
    t,
    { [CLAUDE]: OLD },
    { failOfficialCommand: "kinds" },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /could not tell which kinds of entry advanced/u);
  assert.equal(result.output, "changed=true\n");
  assert.notEqual(result.after, result.before);
});

test("an official action whose tag did not move never runs the tool", (t) => {
  const result = advanceOfficial(t, {
    [CI]: null,
    [CHECKOUT]: commits["actions/checkout"],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.after, result.before);
  assert.equal(result.calls, "");
  assert.equal(result.output, "changed=false\n");
});

test("an official action locked by commit stays, even when a tag bears the commit's name", (t) => {
  const key = `actions/checkout@${PINNED}`;
  const result = advanceOfficial(
    t,
    { [key]: PINNED },
    { upstream: { ...MOVED, [key]: { commit: commits["actions/checkout"] } } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.after.includes(`commit: 'sha1-${PINNED}'`), result.after);
  assert.ok(result.after.includes(commits["actions/checkout"]), result.after);
});

test("a third-party action whose tag moved stays while an official one advances", (t) => {
  const third = "3".repeat(40);
  const result = advanceOfficial(t, { [THIRD]: third });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock({
        [CI]: NEW,
        [CHECKOUT]: commits["actions/checkout"],
        [THIRD]: third,
      }),
    ),
  );
});

test("a commit the tag does not point to in the publisher's repository stays out of the lock", (t) => {
  const fork = "f".repeat(40);
  const result = advanceOfficial(
    t,
    {},
    {
      upstream: { ...MOVED, [CHECKOUT]: { commit: fork } },
      showDetails: true,
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.ok(
    result.stderr
      .split("\n")
      .includes(
        `${CHECKOUT}: sha1-${OLD} -> sha1-${fork} is not the commit its tag points to`,
      ),
    result.stderr,
  );
  assert.equal(result.after, renderLock(officialLock({ [CI]: NEW })));
});

test("an official action that brings a third-party tag, or moves one, stays as committed", (t) => {
  const locked = { [CI]: null, [THIRD]: "3".repeat(40) };
  const brought = "other/action@v1";
  const files = {
    [WORKFLOW]: `steps:\n  - uses: ${CHECKOUT}\n  - uses: ${THIRD}\n`,
  };
  for (const options of [
    { driftOn: THIRD },
    {
      upstream: {
        ...MOVED,
        [CHECKOUT]: { ...MOVED[CHECKOUT], uses: [brought] },
        [brought]: { commit: NEW },
      },
    },
  ]) {
    assertBlocked(
      advanceOfficial(t, locked, { files, ...options }),
      /changes more than an official action/u,
    );
  }
});

test("an official composite may swap the actions it pins by full commit", (t) => {
  const [was, is] = ["a", "b"].map((digit) => digit.repeat(40));
  const result = advanceOfficial(
    t,
    { [CLAUDE]: OLD, [`some/action@${was}`]: was },
    {
      uses: { [CLAUDE]: [`some/action@${was}`] },
      actionFiles: {
        "anthropics/claude-code-action": `runs:\n  using: composite\n  steps:\n    - uses: some/action/sub@${is} # pinned\n    - uses: ./local\n`,
      },
      upstream: {
        ...MOVED,
        [CLAUDE]: { ...MOVED[CLAUDE], uses: [`some/action@${is}`] },
        [`some/action@${is}`]: { commit: is },
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock(
        {
          [CI]: NEW,
          [CHECKOUT]: commits["actions/checkout"],
          [CLAUDE]: commits["anthropics/claude-code-action"],
          [`some/action@${is}`]: is,
        },
        { [CLAUDE]: [`some/action@${is}`] },
      ),
    ),
  );
});

test("an official tag that only another action uses advances while its user stays", (t) => {
  const third = commits["some/action"];
  const result = advanceOfficial(
    t,
    { [THIRD]: third },
    {
      uses: { [THIRD]: [CHECKOUT] },
      files: { [WORKFLOW]: `steps:\n  - uses: ${THIRD}\n  - uses: ${CI}\n` },
      upstream: { ...MOVED, [THIRD]: { commit: third, uses: [CHECKOUT] } },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock(
        { [CI]: NEW, [CHECKOUT]: commits["actions/checkout"], [THIRD]: third },
        { [THIRD]: [CHECKOUT] },
      ),
    ),
  );
});

test("one publisher that cannot be read fails the step while the others advance", (t) => {
  const result = advanceOfficial(t, { [UNREADABLE]: OLD, [CODEQL]: OLD });
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /could not read an official action tag, release or repository/u,
  );
  assert.doesNotMatch(result.stdout + result.stderr, /absent|codeql|checkout/u);
  assert.equal(
    result.after,
    renderLock(
      officialLock({
        [CI]: NEW,
        [CHECKOUT]: commits["actions/checkout"],
        [UNREADABLE]: OLD,
        [CODEQL]: commits["github/codeql-action"],
      }),
    ),
  );
  assert.equal(
    result.output,
    "changed=true\nci-workflows-advanced=true\nofficial-advanced=true\n",
  );
});

test("a blocked official action fails the step, unnamed, while another and ci-workflows advance", (t) => {
  const result = advanceOfficial(
    t,
    { [CLAUDE]: OLD },
    { upstream: { ...MOVED, [CHECKOUT]: { commit: "f".repeat(40) } } },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /changes more than an official action/u);
  assert.doesNotMatch(result.stdout + result.stderr, /checkout|claude/u);
  assert.equal(
    result.after,
    renderLock(
      officialLock({
        [CI]: NEW,
        [CLAUDE]: commits["anthropics/claude-code-action"],
      }),
    ),
  );
  assert.equal(
    result.output,
    "changed=true\nci-workflows-advanced=true\nofficial-advanced=true\n",
  );
});

test("a rewritten official tag keeps its entry and is reported, unnamed, while the others advance", (t) => {
  for (const category of ["unreachable-pin", "tag-commit-mismatch"]) {
    const result = advanceOfficial(
      t,
      { [CODEQL]: OLD },
      { rewritten: { [CHECKOUT]: category } },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /^::error::An official action's locked commit is not what its tag names, or not in the tag's history: the tag was moved or deleted, or this lock was edited\. Check the locked commit first/mu,
    );
    assert.doesNotMatch(result.stdout + result.stderr, /checkout|codeql/u);
    assert.equal(
      result.after,
      renderLock(
        officialLock({
          [CI]: NEW,
          [CODEQL]: commits["github/codeql-action"],
        }),
      ),
    );
    assert.equal(
      result.output,
      "changed=true\nci-workflows-advanced=true\nofficial-advanced=true\n",
    );
  }
});

test("a rewritten official tag that another action uses keeps both entries while the others advance", (t) => {
  const pinned = `other/action@${"c".repeat(40)}`;
  const entries = {
    [CODEQL]: OLD,
    [THIRD]: "3".repeat(40),
    [CHECKOUT]: OLD,
    [pinned]: "c".repeat(40),
  };
  const uses = { [THIRD]: [CHECKOUT, pinned] };
  const result = advanceOfficial(t, entries, {
    uses,
    files: {
      [WORKFLOW]: `steps:\n  - uses: ${CI}\n  - uses: ${CODEQL}\n  - uses: ${THIRD}\n`,
    },
    rewritten: { [CHECKOUT]: "unreachable-pin" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock(
        { ...entries, [CI]: NEW, [CODEQL]: commits["github/codeql-action"] },
        uses,
      ),
    ),
  );
});

test("ci-workflows stays while it uses a rewritten official tag, and another official action advances", (t) => {
  const uses = { [CI]: [CHECKOUT] };
  const result = advanceOfficial(
    t,
    { [CODEQL]: OLD },
    {
      uses,
      files: { [WORKFLOW]: `steps:\n  - uses: ${CI}\n  - uses: ${CODEQL}\n` },
      upstream: { ...MOVED, [CI]: { commit: NEW, uses: [CHECKOUT] } },
      rewritten: { [CHECKOUT]: "unreachable-pin" },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /ci-workflows uses an official action that stays/u,
  );
  assert.equal(
    result.after,
    renderLock(
      officialLock({ [CODEQL]: commits["github/codeql-action"] }, uses),
    ),
  );
});

test("a lock error other than a rewritten official tag still blocks every entry", (t) => {
  for (const rewritten of [
    { [THIRD]: "unreachable-pin" },
    { [CHECKOUT]: "repo-replaced" },
    { [CHECKOUT]: "unreachable-pin", [THIRD]: "unreachable-pin" },
  ]) {
    assertBlocked(
      advanceOfficial(t, { [THIRD]: OLD, [CODEQL]: OLD }, { rewritten }),
      /the committed lock does not verify/u,
    );
  }
});

test("ci-workflows may bring, move and drop an official tag it uses", (t) => {
  const target = commits["actions/checkout"];
  const files = { [WORKFLOW]: `steps:\n  - uses: ${CI}\n` };
  const brought = { [CI]: { commit: NEW, uses: [CHECKOUT] } };
  for (const [entries, uses, upstream, expected, expectedUses] of [
    [{ [CHECKOUT]: null }, {}, brought, { [CHECKOUT]: target }, brought],
    [{}, { [CI]: [CHECKOUT] }, brought, { [CHECKOUT]: target }, brought],
    [
      {},
      { [CI]: [CHECKOUT] },
      { [CI]: { commit: NEW } },
      { [CHECKOUT]: null },
      {},
    ],
  ]) {
    const result = advanceOfficial(t, entries, {
      uses,
      files,
      upstream: { ...MOVED, ...upstream },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.after,
      renderLock(
        officialLock(
          { ...expected, [CI]: NEW },
          expectedUses === brought ? { [CI]: [CHECKOUT] } : {},
        ),
      ),
    );
  }
});

test("an official tag that ci-workflows uses may advance with it after its own step failed", (t) => {
  const uses = { [CI]: [CHECKOUT] };
  const result = advanceOfficial(
    t,
    {},
    {
      uses,
      files: { [WORKFLOW]: `steps:\n  - uses: ${CI}\n` },
      upstream: { ...MOVED, [CI]: { commit: NEW, uses: [CHECKOUT] } },
      failVerifyCall: 2,
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock(
        { [CI]: NEW, [CHECKOUT]: commits["actions/checkout"] },
        uses,
      ),
    ),
  );
});

test("ci-workflows does not bring an official release that is still waiting", (t) => {
  const result = advanceOfficial(
    t,
    { [CHECKOUT]: null },
    {
      files: { [WORKFLOW]: `steps:\n  - uses: ${CI}\n` },
      upstream: { ...MOVED, [CI]: { commit: NEW, uses: [CHECKOUT] } },
      releases: { "actions/checkout v7.0.1": published(MINUTE) },
    },
  );
  assertBlocked(result, /changes more than melodic-software/u);
});

test("an official action waits until its release is 3 days old, without failing the step", (t) => {
  const result = advanceOfficial(
    t,
    {},
    {
      releases: { "actions/checkout v7.0.1": published(3 * DAY - 10 * MINUTE) },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stderr,
    /^::notice::An official action's release, or the commit it names, is younger than the policy's wait\. Its entry moves on a later run\.$/mu,
  );
  assert.doesNotMatch(result.stderr, /::error::/u);
  assert.doesNotMatch(result.stdout + result.stderr, /checkout/u);
  assert.equal(result.after, renderLock(officialLock({ [CI]: NEW })));
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
});

test("an official action no published release names stays and fails the step, unnamed", (t) => {
  for (const releases of [
    {
      "actions/checkout v7.0.1": null,
      "actions/checkout v7": published(400 * DAY),
    },
    { "actions/checkout v7.0.1": published(9 * DAY, { prerelease: true }) },
    { "actions/checkout v7.0.1": published(9 * DAY, { draft: true }) },
    { "actions/checkout v7.0.1": null },
  ]) {
    const result = advanceOfficial(t, {}, { releases });
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /^::error::An official action stays as committed/mu,
    );
    assert.doesNotMatch(result.stdout + result.stderr, /checkout/u);
    assert.equal(result.after, renderLock(officialLock({ [CI]: NEW })));
  }
});

test("a mutable release counts only once GitHub first checked its commit as long ago as the wait", (t) => {
  const commit = commits["actions/checkout"];
  const old = {
    "actions/checkout v7.0.1": published(180 * DAY, { immutable: false }),
  };
  for (const [runs, status, stays, message] of [
    [{ "actions/checkout": checked(MINUTE) }, 0, true, /^::notice::/mu],
    [
      { "actions/checkout": [] },
      1,
      true,
      /^::error::An official action stays/mu,
    ],
    [
      { "actions/checkout": "down" },
      1,
      true,
      /could not read an official action/u,
    ],
    [
      {
        [`actions/checkout ${commit}`]: [
          ...checked(MINUTE),
          ...checked(4 * DAY),
        ],
      },
      0,
      false,
      null,
    ],
  ]) {
    const result = advanceOfficial(t, {}, { releases: old, runs });
    assert.equal(result.status, status, result.stderr);
    if (message) assert.match(result.stderr, message);
    assert.equal(
      result.after,
      renderLock(
        officialLock(stays ? { [CI]: NEW } : { [CI]: NEW, [CHECKOUT]: commit }),
      ),
    );
  }
});

test("an immutable release counts without a push run", (t) => {
  const result = advanceOfficial(
    t,
    {},
    {
      releases: {
        "actions/checkout v7.0.1": published(4 * DAY, { immutable: true }),
      },
      runs: { "actions/checkout": [] },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock({ [CI]: NEW, [CHECKOUT]: commits["actions/checkout"] }),
    ),
  );
  assert.ok(
    !result.api.some((url) => url.includes("check-runs")),
    result.api.join("\n"),
  );
});

test("the youngest release that names the commit decides the wait", (t) => {
  const releases = {
    "actions/checkout v7.0.1": published(90 * DAY),
    [`actions/checkout ${PINNED}`]: published(MINUTE),
  };
  const result = advanceOfficial(t, {}, { releases });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.after, renderLock(officialLock({ [CI]: NEW })));
});

test("a GitHub read that fails twice with a server error is tried again", (t) => {
  const url =
    "https://api.github.com/repos/actions/checkout/releases/tags/v7.0.1";
  const result = advanceOfficial(
    t,
    {},
    {
      releases: {
        "actions/checkout v7.0.1": published(4 * DAY, { failing: 2 }),
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock({ [CI]: NEW, [CHECKOUT]: commits["actions/checkout"] }),
    ),
  );
  assert.equal(result.api.filter((line) => line === url).length, 3);
});

test("a release that cannot be read fails the step while the others advance", (t) => {
  const result = advanceOfficial(
    t,
    { [CODEQL]: OLD },
    { releases: { "actions/checkout v7.0.1": "down" } },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock({ [CI]: NEW, [CODEQL]: commits["github/codeql-action"] }),
    ),
  );
});

test("an official publisher the policy no longer rates auto stays", (t) => {
  const result = advanceOfficial(
    t,
    { [CODEQL]: OLD },
    { policy: writePolicy({ actions: "review" }) },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock({ [CI]: NEW, [CODEQL]: commits["github/codeql-action"] }),
    ),
  );
});

test("a blocked ci-workflows entry fails the step while an official action advances", (t) => {
  const result = advanceOfficial(
    t,
    {},
    {
      upstream: {
        ...MOVED,
        [CI]: { commit: NEW, uses: ["other/action@v1"] },
        "other/action@v1": { commit: NEW },
      },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /changes more than melodic-software/u);
  assert.equal(
    result.after,
    renderLock(officialLock({ [CHECKOUT]: commits["actions/checkout"] })),
  );
  assert.equal(result.output, "changed=true\nofficial-advanced=true\n");
});

test("a missing policy fails the step while ci-workflows advances", (t) => {
  const result = advanceOfficial(t, {}, { policy: `${POLICY}.absent` });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.after, renderLock(officialLock({ [CI]: NEW })));
});

test("ci-workflows advances while an official tag it uses waits, which keeps its committed entry", (t) => {
  const uses = { [CI]: [CHECKOUT] };
  const result = advanceOfficial(
    t,
    {},
    {
      uses,
      files: { [WORKFLOW]: `steps:\n  - uses: ${CI}\n` },
      upstream: { ...MOVED, [CI]: { commit: NEW, uses: [CHECKOUT] } },
      releases: { "actions/checkout v7.0.1": published(MINUTE) },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^::notice::/mu);
  assert.equal(
    result.after,
    renderLock(officialLock({ [CI]: NEW, [CHECKOUT]: OLD }, uses)),
  );
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
});

test("official entries move together in one pass, reading each release once", (t) => {
  const steps = (...keys) => ({
    files: { [WORKFLOW]: keys.map((key) => `  - uses: ${key}\n`).join("") },
  });
  const many = advanceOfficial(
    t,
    { [CI]: null, [CLAUDE]: OLD, [CODEQL]: OLD },
    steps(CHECKOUT, CLAUDE, CODEQL),
  );
  const one = advanceOfficial(t, { [CI]: null }, steps(CHECKOUT));
  for (const result of [many, one])
    assert.equal(result.status, 0, result.stderr);
  assert.equal(
    many.after,
    renderLock(
      officialLock({
        [CI]: null,
        [CHECKOUT]: commits["actions/checkout"],
        [CLAUDE]: commits["anthropics/claude-code-action"],
        [CODEQL]: commits["github/codeql-action"],
      }),
    ),
  );
  assert.equal(
    many.calls.trim().split("\n").length,
    one.calls.trim().split("\n").length,
    "three entries run the tool as often as one",
  );
  assert.deepEqual(many.api, [...new Set(many.api)], "no GitHub read repeats");
  assert.equal(many.output, "changed=true\nofficial-advanced=true\n");
});

test("an official repository that moved, or is not the one locked, stays and fails the step, unnamed", (t) => {
  for (const repositories of [
    { "actions/checkout": "moved" },
    { "actions/checkout": { id: 8 } },
  ]) {
    const result = advanceOfficial(t, { [CODEQL]: OLD }, { repositories });
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /^::error::An official action stays as committed/mu,
    );
    assert.doesNotMatch(result.stdout + result.stderr, /checkout|codeql/u);
    assert.equal(
      result.after,
      renderLock(
        officialLock({ [CI]: NEW, [CODEQL]: commits["github/codeql-action"] }),
      ),
    );
  }
});

test("an official tag that moved back to an older commit stays and fails the step, unnamed", (t) => {
  const target = commits["actions/checkout"];
  const result = advanceOfficial(
    t,
    { [CODEQL]: OLD },
    { compares: { [`actions/checkout ${OLD}...${target}`]: "behind" } },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /^::error::An official action stays as committed/mu,
  );
  assert.doesNotMatch(result.stdout + result.stderr, /checkout|codeql/u);
  assert.equal(
    result.after,
    renderLock(
      officialLock({ [CI]: NEW, [CODEQL]: commits["github/codeql-action"] }),
    ),
  );
});

test("a push run dates a mutable release only for a commit on the default or a protected releases branch", (t) => {
  const target = commits["actions/checkout"];
  const fork = { [`actions/checkout ${target}...main`]: "diverged" };
  const onRelease = {
    ...fork,
    [`actions/checkout ${target}...releases/v7`]: "identical",
  };
  for (const [compares, branches, moves] of [
    [fork, {}, false],
    [onRelease, { "actions/checkout": { "releases/v7": false } }, false],
    [onRelease, { "actions/checkout": { "releases/v7": true } }, true],
  ]) {
    const result = advanceOfficial(t, {}, { compares, branches });
    assert.equal(result.status, moves ? 0 : 1, result.stderr);
    if (!moves) {
      assert.match(
        result.stderr,
        /^::error::An official action stays as committed/mu,
      );
    }
    assert.equal(
      result.after,
      renderLock(
        officialLock(moves ? { [CI]: NEW, [CHECKOUT]: target } : { [CI]: NEW }),
      ),
    );
  }
});

test("only a push run of the publisher's own default or protected releases/* branch dates the commit", (t) => {
  const run = (age, rest) => ({
    created_at: new Date(Date.now() - age).toISOString(),
    event: "push",
    head_branch: "main",
    head_repository: { id: 7 },
    ...rest,
  });
  const protection = { "actions/checkout": { "releases/v7": false } };
  for (const [name, old, branches, moves] of [
    [
      "a fork pull request on its own main",
      { event: "pull_request", head_repository: { id: 99 } },
      {},
      false,
    ],
    ["a fork pull_request_target", { event: "pull_request_target" }, {}, false],
    [
      "a push from another repository",
      { head_repository: { id: 99 } },
      {},
      false,
    ],
    ["a run with no head repository", { head_repository: null }, {}, false],
    ["a tag push", { head_branch: "v7" }, {}, false],
    ["a push to a feature branch", { head_branch: "feature" }, {}, false],
    [
      "a push to an unprotected releases branch",
      { head_branch: "releases/v7" },
      protection,
      false,
    ],
    [
      "a push to a protected releases branch",
      { head_branch: "releases/v7" },
      { "actions/checkout": { "releases/v7": true } },
      true,
    ],
    ["a push to the default branch", {}, {}, true],
  ]) {
    const result = advanceOfficial(
      t,
      {},
      {
        branches,
        runs: { "actions/checkout": [run(30 * DAY, old), run(MINUTE)] },
      },
    );
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    if (!moves) assert.match(result.stderr, /^::notice::/mu, name);
    assert.equal(
      result.after,
      renderLock(
        officialLock(
          moves
            ? { [CI]: NEW, [CHECKOUT]: commits["actions/checkout"] }
            : { [CI]: NEW },
        ),
      ),
      name,
    );
  }
});

function pushRun(age, rest) {
  return {
    created_at: new Date(Date.now() - age).toISOString(),
    event: "push",
    head_branch: "main",
    head_repository: { id: 7 },
    ...rest,
  };
}

test("a tag push named like the default or a protected releases branch does not date the commit", (t) => {
  for (const [name, status, options] of [
    [
      "a tag named like the default branch",
      1,
      {
        repositories: { "actions/checkout": { default_branch: "trunk" } },
        runs: {
          "actions/checkout": [pushRun(30 * DAY, { head_branch: "trunk" })],
        },
      },
    ],
    [
      "a tag named like a protected releases branch",
      0,
      {
        branches: { "actions/checkout": { "releases/v8": true } },
        runs: {
          "actions/checkout": [
            pushRun(30 * DAY, { head_branch: "releases/v8" }),
            pushRun(MINUTE),
          ],
        },
      },
    ],
  ]) {
    const result = advanceOfficial(t, {}, options);
    assert.equal(result.status, status, `${name}: ${result.stderr}`);
    assert.match(
      result.stderr,
      status ? /^::error::An official action/mu : /^::notice::/mu,
      name,
    );
    assert.equal(result.after, renderLock(officialLock({ [CI]: NEW })), name);
  }
});

test("a push run on a releases branch that is gone does not date the commit, and reads on", (t) => {
  const result = advanceOfficial(
    t,
    {},
    {
      runs: {
        "actions/checkout": [
          pushRun(30 * DAY, { head_branch: "releases/v9" }),
          pushRun(MINUTE),
        ],
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^::notice::/mu);
  assert.equal(result.after, renderLock(officialLock({ [CI]: NEW })));
});

test("a push run on a later page of runs dates the commit", (t) => {
  const forks = Array.from({ length: 100 }, () =>
    pushRun(MINUTE, { event: "pull_request", head_repository: { id: 99 } }),
  );
  const result = advanceOfficial(
    t,
    {},
    { runs: { "actions/checkout": [...forks, pushRun(30 * DAY)] } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock({ [CI]: NEW, [CHECKOUT]: commits["actions/checkout"] }),
    ),
  );
  assert.ok(
    result.api.some((url) => /actions\/runs\?.*&page=2$/u.test(url)),
    result.api.join("\n"),
  );
});

test("official-tags.cjs checks the policy alone, and refuses an unknown command", () => {
  const dir = makeTemporaryDirectory("official-tags-commands-");
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{}");
  const run = (...args) =>
    spawnSync(process.execPath, [officialTags, ...args], { encoding: "utf8" });
  assert.equal(run("check", POLICY).status, 0);
  assert.notEqual(run("check", bad).status, 0);
  const unknown = run("frobnicate", POLICY);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command frobnicate/u);
});

test("ci-workflows uses are read from the target copy without its links", (t) => {
  const pinned = `other/action@${"c".repeat(40)}`;
  const result = advanceOfficial(
    t,
    { [CHECKOUT]: null },
    {
      files: {
        [WORKFLOW]: `steps:\n  - uses: ${CI}\n  - uses: ./.github/actions/linked\n`,
      },
      linkedDirs: {
        ".github/actions/linked":
          "runs:\n  steps:\n    - uses: melodic-software/ci-workflows/.github/actions/x@main\n",
      },
      upstream: {
        ...MOVED,
        [CI]: { commit: NEW, uses: [pinned] },
        [pinned]: { commit: "c".repeat(40) },
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock(
      officialLock(
        { [CI]: NEW, [CHECKOUT]: null, [pinned]: "c".repeat(40) },
        { [CI]: [pinned] },
      ),
    ),
  );
  assert.ok(
    !result.api.some((url) => url.includes(".github/actions/x")),
    result.api.join("\n"),
  );
});

test("the uses pattern ends a key at a flow-style comma or brace, and nowhere else", () => {
  const { usesPattern } = require(
    path.join(actionsDir, "repin-actions-lock", "official-tags.cjs"),
  );
  const pattern = usesPattern([CHECKOUT]);
  const matches = (line) =>
    spawnSync("grep", ["-qiE", "--", pattern], { input: line }).status === 0;
  for (const line of [
    `steps: [{uses: ${CHECKOUT}}]`,
    `  - {uses: ${CHECKOUT}, with: {fetch-depth: 0}}`,
    `  - uses: '${CHECKOUT}'`,
    `  - uses: ${CHECKOUT} # pinned`,
    `  - uses: ${CHECKOUT}`,
  ]) {
    assert.ok(matches(line), line);
  }
  for (const line of [
    `  - uses: ${CHECKOUT}.0.1`,
    `  - {uses: ${CHECKOUT}x}`,
    `  - uses: other/${CHECKOUT}`,
  ]) {
    assert.ok(!matches(line), line);
  }
});

function compare(
  t,
  after,
  before = renderLock(COMMITTED),
  options = [],
  api = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-changes-"));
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

test("lock-changes names every edit outside the repository's commit and uses", (t) => {
  const committed = renderLock(COMMITTED);
  for (const [after, problem] of [
    [
      committed.replace(`    '${WORKFLOW}':`, "    '.github/workflows/b.yml':"),
      "lines outside dependencies changed",
    ],
    [
      committed.replace(
        `        commit: 'sha1-${"a".repeat(40)}'`,
        `        commit: 'sha1-${NEW}'`,
      ),
      `${SETUP}: sha1-${"a".repeat(40)} -> sha1-${NEW}`,
    ],
    [
      committed.replace(
        /('melodic-software[^\n]+\n[^\n]+\n[^\n]+\n\s+repo_id: )7/u,
        "$18",
      ),
      `${CI}: more than its commit and uses changed`,
    ],
    [
      renderLock({
        ...COMMITTED,
        dependencies: {
          ...COMMITTED.dependencies,
          [`some/action@${"c".repeat(40)}`]: { commit: NEW },
        },
      }),
      `some/action@${"c".repeat(40)}: absent -> sha1-${NEW}`,
    ],
  ]) {
    assert.notEqual(after, committed, problem);
    const result = compare(t, after);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stdout.split("\n").includes(problem), result.stdout);
  }
});

test("lock-changes refuses to move the repository's entry locked by commit", (t) => {
  const key = `melodic-software/ci-workflows@${PINNED}`;
  const [before, after] = [PINNED, NEW].map((commit) =>
    renderLock({ workflows: {}, dependencies: { [key]: { commit } } }),
  );
  const result = compare(t, after, before);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, `${key}: sha1-${PINNED} -> sha1-${NEW}\n`);
});

test("lock-changes refuses an official entry whose ref is no tag", (t) => {
  const key = "actions/checkout@main";
  const [before, after] = [OLD, "undefined"].map((commit) =>
    renderLock({ workflows: {}, dependencies: { [key]: { commit } } }),
  );
  const result = compare(t, after, before, ["--official", POLICY]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(
    result.stdout,
    `${key}: sha1-${OLD} -> sha1-undefined is not the commit its tag points to\n`,
  );
});

test("lock-changes lets an official entry come or go only with a changed user", (t) => {
  const base = {
    workflows: { [WORKFLOW]: [CI] },
    dependencies: { [CI]: { commit: OLD } },
  };
  const target = commits["actions/checkout"];
  const withCheckout = (ciCommit, ciUses, checkout = target) =>
    renderLock({
      workflows: base.workflows,
      dependencies: {
        [CI]: { commit: ciCommit, uses: ciUses },
        ...(checkout ? { [CHECKOUT]: { commit: checkout } } : {}),
      },
    });
  for (const [before, after, problem] of [
    [
      renderLock(base),
      withCheckout(OLD, undefined),
      `${CHECKOUT}: added while no changed entry started using it`,
    ],
    [
      withCheckout(OLD, undefined),
      renderLock(base),
      `${CHECKOUT}: removed while no changed entry stopped using it`,
    ],
    [
      renderLock(base),
      withCheckout(OLD, [CHECKOUT]),
      `${CHECKOUT}: added while no changed entry started using it`,
    ],
  ]) {
    const result = compare(t, after, before, ["--official", POLICY]);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stdout.split("\n").includes(problem), result.stdout);
  }
  for (const [before, after, declared] of [
    [renderLock(base), withCheckout(NEW, [CHECKOUT]), [CHECKOUT]],
    [
      withCheckout(OLD, [CHECKOUT], OLD),
      renderLock({ ...base, dependencies: { [CI]: { commit: NEW } } }),
      [],
    ],
  ]) {
    const result = compare(
      t,
      after,
      before,
      ["--official", POLICY],
      ciDeclares(declared),
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
});

test("lock-changes refuses ci-workflows uses its action files do not declare at the new commit", (t) => {
  const pinned = `other/action@${"c".repeat(40)}`;
  const before = renderLock(COMMITTED);
  const after = renderLock({
    ...COMMITTED,
    dependencies: {
      ...COMMITTED.dependencies,
      [CI]: { commit: NEW, uses: [SETUP, pinned] },
      [pinned]: { commit: "c".repeat(40) },
    },
  });
  const refused = compare(t, after, before, [], ciDeclares([SETUP]));
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(
    refused.stdout,
    `${CI}: its uses are not what its action file declares at that commit\n`,
  );
  const declared = compare(t, after, before, [], ciDeclares([SETUP, pinned]));
  assert.equal(declared.status, 0, declared.stdout + declared.stderr);
});

test("lock-changes never reads a path with a dot segment, and asks curl to keep each path as is", (t) => {
  const root = makeTemporaryDirectory("lock-changes-dots-");
  fs.mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
  fs.writeFileSync(
    path.join(root, WORKFLOW),
    [
      "jobs:",
      "  a:",
      "    steps:",
      "      - uses: melodic-software/ci-workflows/../../../evil/repo/contents@main",
      "      - uses: melodic-software/ci-workflows/.github/./actions/a@main",
      "      - uses: melodic-software/ci-workflows/.github/actions/a@main",
      "      - uses: ./.github/../../outside",
      "",
    ].join("\n"),
  );
  const after = renderLock({
    ...COMMITTED,
    dependencies: {
      ...COMMITTED.dependencies,
      [CI]: { commit: NEW, uses: [SETUP] },
    },
  });
  const before = renderLock({
    ...COMMITTED,
    dependencies: { ...COMMITTED.dependencies, [CI]: { commit: OLD } },
  });
  const result = compare(t, after, before, ["--root", root], {
    actionFiles: {
      "melodic-software/ci-workflows/.github/actions/a": actionFile([SETUP]),
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.api, [
    `https://api.github.com/repos/melodic-software/ci-workflows/contents/.github/actions/a/action.yml?ref=${NEW}`,
  ]);
});

test("lock-changes reads the ci-workflows actions the lock's workflows use, through local actions, and no reusable workflow", (t) => {
  const pinned = `other/action@${"c".repeat(40)}`;
  const root = makeTemporaryDirectory("lock-changes-root-");
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write(
    WORKFLOW,
    [
      "jobs:",
      "  a:",
      "    uses: melodic-software/ci-workflows/.github/workflows/r.yml@main",
      "  b:",
      "    steps:",
      "      - uses: melodic-software/ci-workflows/.github/actions/a@main",
      "      - uses: ./.github/actions/local",
      "",
    ].join("\n"),
  );
  write(
    ".github/workflows/not-locked.yml",
    "jobs:\n  c:\n    steps:\n      - uses: melodic-software/ci-workflows/.github/actions/unlocked@main\n",
  );
  write(
    ".github/actions/local/action.yml",
    "runs:\n  steps:\n    - uses: melodic-software/ci-workflows/.github/actions/b@main\n",
  );
  const before = renderLock(COMMITTED);
  const after = renderLock({
    ...COMMITTED,
    dependencies: {
      ...COMMITTED.dependencies,
      [CI]: { commit: NEW, uses: [SETUP, pinned] },
      [pinned]: { commit: "c".repeat(40) },
    },
  });
  const files = (extra) => ({
    actionFiles: {
      "melodic-software/ci-workflows/.github/actions/a": actionFile([
        "melodic-software/ci-workflows/.github/actions/c@main",
      ]),
      "melodic-software/ci-workflows/.github/actions/b": actionFile([SETUP]),
      "melodic-software/ci-workflows/.github/actions/c": actionFile([pinned]),
      ...extra,
    },
  });
  const read = compare(
    t,
    after,
    before,
    ["--root", root],
    files({
      "melodic-software/ci-workflows/.github/workflows/r.yml": actionFile([
        "x/y@v1",
      ]),
      "melodic-software/ci-workflows/.github/actions/unlocked": actionFile([
        "x/y@v1",
      ]),
    }),
  );
  assert.equal(read.status, 0, read.stdout + read.stderr);
  for (const extra of [
    { "melodic-software/ci-workflows/.github/actions/c": actionFile([]) },
    {
      "melodic-software/ci-workflows/.github/actions/b": actionFile([
        SETUP,
        "x/y@v1",
      ]),
    },
  ]) {
    const result = compare(t, after, before, ["--root", root], files(extra));
    assert.equal(result.status, 1, result.stderr);
    assert.equal(
      result.stdout,
      `${CI}: its uses are not what its action file declares at that commit\n`,
    );
  }
});

test("lock-changes refuses a new official entry that names another repository", (t) => {
  const before = renderLock({
    workflows: { [WORKFLOW]: [CI] },
    dependencies: { [CI]: { commit: OLD } },
  });
  const after = renderLock({
    workflows: { [WORKFLOW]: [CI] },
    dependencies: {
      [CI]: { commit: NEW, uses: [CHECKOUT] },
      [CHECKOUT]: { commit: commits["actions/checkout"] },
    },
  });
  for (const [repositories, problem] of [
    [
      { "actions/checkout": { id: 8 } },
      "its repository is not the one the lock records",
    ],
    [{ "actions/checkout": { owner: { id: 4 } } }, null],
    [{ "actions/checkout": "moved" }, "its repository moved to another name"],
  ]) {
    const result = compare(t, after, before, ["--official", POLICY], {
      repositories,
      ...ciDeclares([CHECKOUT]),
    });
    if (problem === null) {
      assert.equal(result.status, 0, result.stdout + result.stderr);
      continue;
    }
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, `${CHECKOUT}: ${problem}\n`);
  }
  const owned = after.replace(
    `        commit: 'sha1-${commits["actions/checkout"]}'\n        repo_id: 7`,
    `        commit: 'sha1-${commits["actions/checkout"]}'\n        repo_id: 7\n        owner_id: 4`,
  );
  assert.notEqual(owned, after);
  const result = compare(
    t,
    owned,
    before,
    ["--official", POLICY],
    ciDeclares([CHECKOUT]),
  );
  assert.equal(
    result.stdout,
    `${CHECKOUT}: its repository is not the one the lock records\n`,
  );
});

test("lock-changes refuses an official move to an older commit, or to uses its action file does not declare", (t) => {
  const target = commits["anthropics/claude-code-action"];
  const before = renderLock({
    workflows: { [WORKFLOW]: [CLAUDE] },
    dependencies: { [CLAUDE]: { commit: OLD } },
  });
  const moved = (uses) =>
    renderLock({
      workflows: { [WORKFLOW]: [CLAUDE] },
      dependencies: {
        [CLAUDE]: { commit: target, uses },
        ...(uses ? { [FOO]: { commit: commits["actions/foo"] } } : {}),
      },
    });
  for (const [after, api, problem] of [
    [
      moved(),
      {
        compares: {
          [`anthropics/claude-code-action ${OLD}...${target}`]: "behind",
        },
      },
      `sha1-${OLD} -> sha1-${target} is not a later commit than the locked one`,
    ],
    [
      moved([FOO]),
      {},
      "its uses are not what its action file declares at that commit",
    ],
  ]) {
    const result = compare(t, after, before, ["--official", POLICY], api);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, `${CLAUDE}: ${problem}\n`);
  }
  const declared = compare(t, moved([FOO]), before, ["--official", POLICY], {
    actionFiles: {
      "anthropics/claude-code-action": `runs:\n  steps:\n    - {uses: ${FOO}}\n`,
    },
  });
  assert.equal(declared.status, 0, declared.stdout + declared.stderr);
});

test("lock-changes refuses a uses change on an official entry that did not move", (t) => {
  const [before, after] = [[], [SETUP]].map((uses) =>
    renderLock({
      workflows: { [WORKFLOW]: [CHECKOUT] },
      dependencies: {
        [CHECKOUT]: { commit: commits["actions/checkout"], uses },
        [SETUP]: { commit: "a".repeat(40) },
      },
    }),
  );
  const result = compare(t, after, before, ["--official", POLICY]);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, `${CHECKOUT}: changed without moving\n`);
});

test("lock-changes refuses a line that another YAML reader could read differently", (t) => {
  const committed = renderLock(COMMITTED);
  const hidden = renderLock({
    ...COMMITTED,
    dependencies: {
      ...COMMITTED.dependencies,
      "actions/checkout@v7": { commit: NEW },
    },
  }).replaceAll("\n", "\r");
  const [a, b] = ["c", "d"].map((digit) => digit.repeat(40));
  for (const [line, after] of [
    [1, `# note\r${hidden}---\r\n${committed}`],
    [
      7,
      `${committed.replace(
        "dependencies:\n",
        `$&    { a/b@${a}: {commit: sha1-${a}, ref: a"}, c/d@${b}: {commit: sha1-${b}, ref: "c}\n`,
      )}    # "}, 'actions/checkout@v7': {ref: 'v7', commit: 'sha1-${NEW}', repo_id: 7}}\n`,
    ],
    [10, committed.replace("repo_id: 7", "repo_id: 07")],
    [10, committed.replace("repo_id: 7", "repo_id: 7 # note")],
    [1, `\uFEFF${committed}`],
  ]) {
    const result = compare(t, after);
    assert.equal(result.status, 1, after);
    assert.equal(
      result.stdout,
      `the locks could not be compared: after line ${line} is not one gh-actions-lock writes\n`,
    );
  }
});

test("lock-changes reads every line shape gh-actions-lock writes", (t) => {
  const committed =
    `# This file is machine-generated by \`gh actions-lock\`.\n${renderLock(COMMITTED)}`
      .replace(
        "dependencies:\n",
        "    '.github/workflows/no-actions.yml': []\ndependencies:\n",
      )
      .replaceAll(
        "        ref: ",
        "        hostname: 'github.com'\n        ref: ",
      )
      .replaceAll(
        "repo_id: 7",
        "owner_id: 44036562\n        repo_id: 1277198087",
      );
  const result = compare(t, committed, committed);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("lock-changes fails closed on a lock it cannot read", (t) => {
  for (const unreadable of ["workflows: [", "version: 'v0.0.3'\n"]) {
    const result = compare(t, unreadable);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /the locks could not be compared/u);
  }
});

const workflowLines = fs
  .readFileSync(
    path.join(__dirname, "..", "workflows", "sync-standards.yml"),
    "utf8",
  )
  .split(/\r?\n/u);
const syncSteps = workflowLines
  .filter((line) => line.startsWith("      - name: "))
  .map((line) => line.slice("      - name: ".length));

function stepBlock(name) {
  const start = workflowLines.indexOf(`      - name: ${name}`);
  const length = workflowLines
    .slice(start + 1)
    .findIndex((line) => line.startsWith("      - "));
  return workflowLines
    .slice(start, length === -1 ? undefined : start + 1 + length)
    .join("\n");
}

test("the sync advances the lock between applying components and computing the prepared tree", () => {
  const order = [
    "Apply managed components",
    "Advance the target's ci-workflows lock",
    "Build reviewed sync PR body",
    "Compute the prepared sync tree",
  ].map((name) => syncSteps.indexOf(name));
  assert.ok(!order.includes(-1), syncSteps.join("\n"));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  const block = stepBlock("Advance the target's ci-workflows lock");
  assert.match(block, /if: steps\.merge-queue\.outputs\.queued != 'true'/u);
  assert.match(block, /uses: \$\/\.github\/actions\/repin-actions-lock/u);
  assert.match(block, /path: \.target/u);
  assert.match(block, /token: \$\{\{ github\.token \}\}/u);
  assert.match(
    block,
    /official-policy: \$\{\{ github\.workspace \}\}\/\.standards-src\/components\/dependabot-policy\/policy\.json/u,
  );
});

test("a failed advance keeps the sync going and then fails the target's job", () => {
  assert.match(
    stepBlock("Advance the target's ci-workflows lock"),
    /continue-on-error: true/u,
  );
  const last = syncSteps.at(-1);
  assert.equal(last, "Fail when the lock could not be advanced");
  const block = stepBlock(last);
  assert.match(block, /if: steps\.advance-lock\.outcome == 'failure'/u);
  assert.match(block, /exit 1/u);
});
