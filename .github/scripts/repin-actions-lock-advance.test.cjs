"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const actionsDir = path.join(__dirname, "..", "actions");
const relockScript = path.join(actionsDir, "repin-actions-lock", "relock.sh");
const lockChanges = path.join(
  actionsDir,
  "repin-actions-lock",
  "lock-changes.cjs",
);

const LOCK = ".github/workflows/actions.lock";
const WORKFLOW = ".github/workflows/bump.yml";
const CI = "melodic-software/ci-workflows@main";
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
  const { renderLock, upstream, failVerifyCall, driftOn, log } = JSON.parse(
    process.env.SIMULATION,
  );
  const render = new Function(`return (${renderLock})`)();
  const { parseWorkflow } = require(process.env.SIMULATION_PARSER);
  const args = process.argv.slice(2);
  fs.appendFileSync(log, `${args.join(" ")}\n`);
  const calls = fs.readFileSync(log, "utf8").trim().split("\n");
  const lockPath = ".github/workflows/actions.lock";
  const lock = parseWorkflow(fs.readFileSync(lockPath, "utf8"));
  const dependencies = {};
  for (const [key, entry] of Object.entries(lock.dependencies)) {
    dependencies[key] = { commit: entry.commit.slice(5), uses: entry.uses };
  }
  const paths = args.filter((arg) => !arg.startsWith("--"));
  const scanned = paths.length
    ? paths
    : fs
        .readdirSync(".github/workflows")
        .filter((name) => name.endsWith(".yml"))
        .map((name) => `.github/workflows/${name}`);
  console.log(scanned.join("\n"));
  const used = (file) =>
    [
      ...fs
        .readFileSync(file, "utf8")
        .matchAll(/^\s*(?:- )?uses:\s+([^/\s]+\/[^/@\s]+)[^@\s]*@(\S+)/gmu),
    ].map(([, repo, ref]) => `${repo}@${ref}`);
  if (args.includes("--verify")) {
    const call = calls.filter((line) => line.startsWith("--verify")).length;
    const missing = scanned.flatMap(used).filter((key) => !dependencies[key]);
    process.exit(call === failVerifyCall || missing.length > 0 ? 1 : 0);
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
    showDetails = false,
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
  if (locked && linkOutside !== LOCK) write(LOCK, before);

  const inode = locked && fs.statSync(path.join(target, LOCK)).ino;

  const binary = path.join(dir, "gh-actions-lock");
  fs.writeFileSync(
    binary,
    `#!${process.execPath}\n(${simulateGhActionsLock.toString()})();\n`,
    { mode: 0o755 },
  );
  const log = path.join(dir, "calls.log");
  const output = path.join(dir, "output");
  fs.writeFileSync(log, "");
  fs.writeFileSync(output, "");
  const result = spawnSync("bash", [relockScript], {
    cwd: target,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: dir,
      RELOCK_COMMAND: "advance",
      RELOCK_LOCK_BIN: binary,
      RELOCK_SHOW_DETAILS: String(showDetails),
      SIMULATION: JSON.stringify({
        renderLock: renderLock.toString(),
        upstream,
        failVerifyCall,
        driftOn,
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
  assert.equal(result.output, "changed=true\n");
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
  assert.equal(result.output, "changed=true\n");
});

test("a symlink the target plants where the tool writes is not followed", (t) => {
  const result = advance(t, { linkOutside: `${LOCK}.tmp` });
  assert.equal(result.outside, "untouched");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "changed=true\n");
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

function compare(t, after, before = renderLock(COMMITTED)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-changes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["before", "after"].map((name) => path.join(dir, name));
  fs.writeFileSync(files[0], before);
  fs.writeFileSync(files[1], after);
  return spawnSync(
    process.execPath,
    [lockChanges, ...files, "melodic-software/ci-workflows"],
    { encoding: "utf8" },
  );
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
    path.join(__dirname, "..", "workflows", "maintenance-sync-standards.yml"),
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
  assert.match(block, /command: advance/u);
  assert.match(block, /path: \.target/u);
  assert.match(block, /token: \$\{\{ github\.token \}\}/u);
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
