"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { compareCodeUnits } = require("#automation-core/types");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { NO_GIT_CONFIG } = require("./git-fixtures.cjs");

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

function renderLock({ workflows, dependencies }) {
  const lines = ["version: 'v0.0.3'", "workflows:"];
  for (const [file, keys] of Object.entries(workflows)) {
    lines.push(`    '${file}':`, ...keys.map((key) => `        - '${key}'`));
  }
  lines.push("dependencies:");
  const sorted = Object.keys(dependencies).sort((a, b) => (a < b ? -1 : 1));
  for (const key of sorted) {
    const { commit, uses = [] } = dependencies[key];
    lines.push(
      `    '${key}':`,
      `        ref: '${key.split("@")[1]}'`,
      `        commit: 'sha1-${commit}'`,
      "        repo_id: 7",
    );
    if (uses.length > 0) {
      lines.push("        uses:", ...uses.map((use) => `            - '${use}'`));
    }
  }
  return `${lines.join("\n")}\n`;
}

function simulateGhActionsLock() {
  const fs = require("node:fs");
  const {
    renderLock,
    upstream: upstreamAtStart,
    upstreamFromFirstReadOf = {},
    failVerifyCall,
    failVerifyFinding = { category: "not-pinned" },
    driftOn,
    rewritten,
    incomplete = [],
    nestedUses,
    log,
  } = JSON.parse(process.env.SIMULATION);
  const render = new Function(`return (${renderLock})`)();
  const { parseWorkflow } = require(process.env.SIMULATION_PARSER);
  const args = process.argv.slice(2);
  fs.appendFileSync(log, `${args.join(" ")}\n`);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  const upstream = { ...upstreamAtStart };
  for (const [workflow, later] of Object.entries(upstreamFromFirstReadOf)) {
    if (calls.some((call) => call.includes(workflow))) Object.assign(upstream, later);
  }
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
  const usesIn = (file) =>
    [
      ...fs
        .readFileSync(file, "utf8")
        .matchAll(/^\s*(?:- )?uses:\s+(([^/\s]+\/[^/@\s]+)[^@\s]*)@(\S+)/gmu),
    ].map(([, action, repo, ref]) => ({
      key: `${repo}@${ref}`,
      nested: nestedUses[action] ?? [],
    }));
  const used = (file) => usesIn(file).map(({ key }) => key);
  const reached = new Set(scanned.flatMap(used));
  for (const key of reached) {
    for (const use of dependencies[key]?.uses ?? []) reached.add(use);
  }
  const findings = [
    ...Object.entries(rewritten)
      .filter(([key]) => reached.has(key))
      .map(([dependency, category]) => ({
        category,
        severity: "error",
        dependency,
      })),
    ...incomplete
      .filter(
        ({ dependency, required_by: requiredBy }) =>
          reached.has(requiredBy) && dependencies[requiredBy] && !dependencies[dependency],
      )
      .map(({ dependency, required_by: requiredBy }) => ({
        category: "incomplete-lockfile",
        severity: "error",
        dependency,
        required_by: requiredBy,
      })),
  ];
  const moved = [...reached]
    .filter(
      (key) =>
        dependencies[key] && upstream[key] && dependencies[key].commit !== upstream[key].commit,
    )
    .map((dependency) => ({
      category: "ref-moved",
      severity: "warning",
      dependency,
    }));
  const report = (found) => {
    if (args.some((arg) => arg.startsWith("--json"))) {
      fs.writeSync(1, `${JSON.stringify({ findings: [...found, ...moved] })}\n`);
    }
  };
  if (args.includes("--verify-local")) {
    const unlike = scanned.flatMap((workflow) => {
      const listed = lock.workflows[workflow] ?? [];
      const named = used(workflow);
      const finding = (category) => (dependency) => ({
        category,
        severity: "error",
        workflow,
        dependency,
      });
      return [
        ...listed.filter((key) => !named.includes(key)).map(finding("stale")),
        ...named.filter((key) => !listed.includes(key)).map(finding("not-pinned")),
      ];
    });
    report(unlike);
    const complete = [...reached].every((key) => dependencies[key]);
    process.exit(complete && unlike.length === 0 ? 0 : 1);
  }
  if (findings.length > 0) {
    report(findings);
    process.exit(1);
  }
  if (args.includes("--verify")) {
    const call = calls.filter((line) => line.startsWith("--verify")).length;
    const missing = scanned.flatMap(used).filter((key) => !dependencies[key]);
    if (call === failVerifyCall && !failVerifyFinding) process.exit(2);
    const failed = call === failVerifyCall || missing.length > 0;
    report(
      failed
        ? [failVerifyFinding].flat().map((finding) => ({
            severity: "error",
            workflow: scanned[0],
            ...finding,
          }))
        : [],
    );
    process.exit(failed ? 1 : 0);
  }
  const pinnedKeys = new Set(Object.values(lock.workflows).flat());
  const discovered = [];
  for (const file of scanned) {
    const pinnedByFile = lock.workflows[file] ?? [];
    for (const { key, nested } of usesIn(file)) {
      const recorded = dependencies[key]?.uses ?? [];
      const unrecorded = nested.filter((use) => !recorded.includes(use));
      if (!pinnedByFile.includes(key)) {
        discovered.push([key, unrecorded]);
        if (!pinnedKeys.has(key) || !dependencies[key]) continue;
        if (dependencies[key].commit === upstream[key].commit) continue;
        report([{ category: "not-pinned", severity: "error", workflow: file, dependency: key }]);
        process.stderr.write(`conflicting planned target ${key}\n`);
        process.exit(2);
      }
      if (dependencies[key] && unrecorded.length > 0) {
        report([
          {
            category: "incomplete-lockfile",
            severity: "error",
            dependency: key,
          },
        ]);
        process.exit(1);
      }
    }
  }
  const pinned = scanned.map((file) => [
    file,
    [...new Set(used(file))].sort((a, b) => (a < b ? -1 : 1)),
  ]);
  const workflows = Object.fromEntries(
    Object.entries({
      ...lock.workflows,
      ...Object.fromEntries(pinned),
    }).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const kept = {};
  const keep = (key) => {
    if (kept[key]) return;
    const live = args.includes("--relock") || key === driftOn;
    const entry = live ? upstream[key] : (dependencies[key] ?? upstream[key]);
    const found = discovered.flatMap(([user, uses]) => (user === key ? uses : []));
    const uses = [...new Set([...(entry.uses ?? []), ...found])];
    kept[key] = { ...entry, uses };
    for (const use of uses) keep(use);
  };
  for (const key of Object.values(workflows).flat()) keep(key);
  fs.writeFileSync(`${lockPath}.tmp`, render({ workflows, dependencies: kept }));
  fs.renameSync(`${lockPath}.tmp`, lockPath);
  report([]);
}

function simulateGitHubApi() {
  const fs = require("node:fs");
  const url = process.argv.at(-1);
  fs.appendFileSync(process.env.API_LOG, `${url}\n`);
  if (!process.argv.includes("--path-as-is")) {
    fs.appendFileSync(process.env.API_LOG, "curl may normalize the path\n");
  }
  const { releases, repositories, runs, compares, actionFiles, branches } = JSON.parse(
    process.env.GITHUB_API,
  );
  const reply = (value, found) => {
    if (value === "down") process.exit(28);
    if (value === "moved") return process.stdout.write('{"message":"Moved"}\n301');
    process.stdout.write(found ? `${JSON.stringify(found)}\n200` : '{"message":"Not Found"}\n404');
  };
  const api = "https://api.github.com/repos/";
  const path = url.slice(api.length);
  const release = /^(.+?\/.+?)\/releases\/tags\/(.+)$/u.exec(path);
  const checks = /^(.+?\/.+?)\/actions\/runs\?head_sha=([0-9a-f]{40})&/u.exec(path);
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
    return reply(value, value && { tag_name: decodeURIComponent(tag), ...value });
  }
  const compare = /^(.+?\/.+?)\/compare\/(.+?)\.\.\.(.+?)\?per_page=1$/u.exec(path);
  if (compare) {
    const [, repository, base, head] = compare.map(decodeURIComponent);
    const value = compares[`${repository} ${base}...${head}`] ?? compares[repository];
    return reply(value, { status: value ?? "ahead" });
  }
  const refs = /^(.+?\/.+?)\/git\/matching-refs\/heads\/releases\/$/u.exec(path);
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
  const file = /^(.+?\/.+?)\/contents\/(?:(.+)\/)?(action\.ya?ml)\?ref=([0-9a-f]{40})$/u.exec(path);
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
  const value = repositories[path];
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
    upstreamFromFirstReadOf,
    failVerifyCall,
    failVerifyFinding,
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
    incomplete = [],
    nestedUses = {},
    releases = {},
    repositories = {},
    runs = {},
    compares = {},
    actionFiles = {},
    branches = {},
    failOfficialCommand,
    managedWorkflows = [],
    retiredWorkflows = [],
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "advance-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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

  const inode = locked && fs.statSync(path.join(target, LOCK)).ino;

  const binary = path.join(dir, "gh-actions-lock");
  fs.writeFileSync(binary, `#!${process.execPath}\n(${simulateGhActionsLock.toString()})();\n`, {
    mode: 0o755,
  });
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
        renderLock: renderLock.toString(),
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
