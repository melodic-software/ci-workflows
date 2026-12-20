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
  officialTags,
  WORKFLOW,
  CI,
  OLD,
  NEW,
  SETUP,
  renderLock,
  MINUTE,
  checked,
  actionFile,
  ciDeclares,
  simulatedApi,
  COMMITTED,
  GITHUB_ENV,
  commits,
  PINNED,
  CHECKOUT,
  CLAUDE,
  CODEQL,
  THIRD,
  FOO,
  POLICY,
} = require("./repin-actions-lock-fixtures.cjs");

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

const chainWorkflows = { [WORKFLOW]: [CI] };

function officialChain(
  ciCommit,
  { ciUses = [CLAUDE], claudeUses = [CHECKOUT], checkoutUses } = {},
) {
  return renderLock({
    workflows: chainWorkflows,
    dependencies: {
      [CI]: { commit: ciCommit, uses: ciUses },
      [CLAUDE]: {
        commit: commits["anthropics/claude-code-action"],
        uses: claudeUses,
      },
      [CHECKOUT]: { commit: commits["actions/checkout"], uses: checkoutUses },
    },
  });
}

function ciAlone(ciCommit) {
  return renderLock({
    workflows: chainWorkflows,
    dependencies: { [CI]: { commit: ciCommit } },
  });
}

function chainDeclares(claudeDeclares, checkoutDeclares = []) {
  return {
    actionFiles: {
      [CI.split("@")[0]]: actionFile([CLAUDE]),
      "anthropics/claude-code-action": actionFile(claudeDeclares),
      "actions/checkout": actionFile(checkoutDeclares),
    },
  };
}

test("lock-changes lets a moved entry bring an official composite and the official action it uses", (t) => {
  const result = compare(
    t,
    officialChain(NEW),
    ciAlone(OLD),
    ["--official", POLICY],
    chainDeclares([CHECKOUT]),
  );
  assert.equal(result.status, 0, result.stdout);
});

test("lock-changes lets a moved entry drop an official composite and the official action it used", (t) => {
  const result = compare(
    t,
    ciAlone(NEW),
    officialChain(OLD),
    ["--official", POLICY],
    ciDeclares([]),
  );
  assert.equal(result.status, 0, result.stdout);
});

test("lock-changes ends on official entries that come in using each other", (t) => {
  const result = compare(
    t,
    officialChain(NEW, { checkoutUses: [CLAUDE] }),
    ciAlone(OLD),
    ["--official", POLICY],
    chainDeclares([CHECKOUT], [CLAUDE]),
  );
  assert.equal(result.status, 0, result.stdout);
});

test("lock-changes refuses an official chain no changed entry uses, or one its action file does not declare", (t) => {
  const unrooted = compare(
    t,
    officialChain(OLD, { ciUses: [] }),
    ciAlone(OLD),
    ["--official", POLICY],
    chainDeclares([CHECKOUT]),
  );
  assert.equal(unrooted.status, 1, unrooted.stdout);
  assert.deepEqual(unrooted.stdout.trim().split("\n").sort(), [
    `${CHECKOUT}: added while no changed entry started using it`,
    `${CLAUDE}: added while no changed entry started using it`,
  ]);
  const undeclared = compare(
    t,
    officialChain(NEW),
    ciAlone(OLD),
    ["--official", POLICY],
    chainDeclares([]),
  );
  assert.equal(undeclared.status, 1, undeclared.stdout);
  assert.deepEqual(undeclared.stdout.trim().split("\n"), [
    `${CLAUDE}: its uses are not what its action file declares at that commit`,
  ]);
});

test("lock-changes refuses official entries that come in using only each other", (t) => {
  const result = compare(
    t,
    officialChain(OLD, { ciUses: [], checkoutUses: [CLAUDE] }),
    ciAlone(OLD),
    ["--official", POLICY],
    chainDeclares([CHECKOUT], [CLAUDE]),
  );
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n").sort(), [
    `${CHECKOUT}: added while no changed entry started using it`,
    `${CLAUDE}: added while no changed entry started using it`,
  ]);
});

test("lock-changes refuses a third-party action that an added official composite brings", (t) => {
  const third = commits["some/action"];
  const after = renderLock({
    workflows: chainWorkflows,
    dependencies: {
      [CI]: { commit: NEW, uses: [CLAUDE] },
      [CLAUDE]: {
        commit: commits["anthropics/claude-code-action"],
        uses: [THIRD],
      },
      [THIRD]: { commit: third },
    },
  });
  const result = compare(t, after, ciAlone(OLD), ["--official", POLICY], {
    actionFiles: {
      [CI.split("@")[0]]: actionFile([CLAUDE]),
      "anthropics/claude-code-action": actionFile([THIRD]),
    },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    `${THIRD}: absent -> sha1-${third}`,
  ]);
});

test("lock-changes refuses removing an official entry that an entry which stays still uses", (t) => {
  const workflows = { [WORKFLOW]: [CI, CODEQL] };
  const codeql = {
    commit: commits["github/codeql-action"],
    uses: [CHECKOUT],
  };
  const before = renderLock({
    workflows,
    dependencies: {
      [CI]: { commit: OLD, uses: [CLAUDE] },
      [CLAUDE]: {
        commit: commits["anthropics/claude-code-action"],
        uses: [CHECKOUT],
      },
      [CHECKOUT]: { commit: commits["actions/checkout"] },
      [CODEQL]: codeql,
    },
  });
  const after = renderLock({
    workflows,
    dependencies: { [CI]: { commit: NEW }, [CODEQL]: codeql },
  });
  const result = compare(
    t,
    after,
    before,
    ["--official", POLICY],
    ciDeclares([]),
  );
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    `${CHECKOUT}: removed while the lock still uses it`,
  ]);
});

test("lock-changes reads an action's owner and name in any case but its ref exactly", (t) => {
  const run = (declared) =>
    compare(t, officialChain(NEW), ciAlone(OLD), ["--official", POLICY], {
      actionFiles: {
        [CI.split("@")[0]]: actionFile([CLAUDE]),
        "anthropics/claude-code-action": actionFile([declared]),
      },
    });
  const owner = run("Actions/Checkout@v7");
  assert.equal(owner.status, 0, owner.stdout);
  const ref = run("actions/checkout@V7");
  assert.equal(ref.status, 1, ref.stdout);
  assert.deepEqual(ref.stdout.trim().split("\n"), [
    `${CLAUDE}: its uses are not what its action file declares at that commit`,
  ]);
});

test("lock-changes accepts an official entry the lock re-keys in another case at the same commit", (t) => {
  const workflows = { [WORKFLOW]: [CI] };
  const checkout = { commit: commits["actions/checkout"] };
  const before = renderLock({
    workflows,
    dependencies: {
      [CI]: { commit: OLD, uses: ["Actions/checkout@v7"] },
      "Actions/checkout@v7": checkout,
    },
  });
  const after = renderLock({
    workflows,
    dependencies: {
      [CI]: { commit: NEW, uses: [CHECKOUT] },
      [CHECKOUT]: checkout,
    },
  });
  const result = compare(
    t,
    after,
    before,
    ["--official", POLICY],
    ciDeclares([CHECKOUT]),
  );
  assert.equal(result.status, 0, result.stdout);
});

function rekeyed(
  t,
  { from = {}, to = {}, workflowKeys = [], options = [], api = {} },
) {
  const workflows = { [WORKFLOW]: [CI, ...workflowKeys] };
  const before = renderLock({
    workflows,
    dependencies: {
      [CI]: { commit: OLD, uses: ["Actions/checkout@v7"] },
      ...from,
    },
  });
  const after = renderLock({
    workflows,
    dependencies: { [CI]: { commit: NEW, uses: [CHECKOUT] }, ...to },
  });
  return compare(t, after, before, ["--official", POLICY, ...options], {
    ...ciDeclares([CHECKOUT]),
    ...api,
  });
}

const checkoutAtTag = { commit: commits["actions/checkout"] };

test("lock-changes holds a re-keyed official entry until its release has waited", (t) => {
  const rename = {
    from: { "Actions/checkout@v7": checkoutAtTag },
    to: { [CHECKOUT]: checkoutAtTag },
    options: ["--wait"],
  };
  const aged = rekeyed(t, rename);
  assert.equal(aged.status, 0, aged.stdout);
  const young = rekeyed(t, {
    ...rename,
    api: { runs: { "actions/checkout": checked(MINUTE) } },
  });
  assert.equal(young.status, 1, young.stdout);
  assert.deepEqual(young.stdout.trim().split("\n"), [
    `${CHECKOUT}: its commit is younger than the policy's wait`,
  ]);
});

test("lock-changes refuses a re-keyed official entry at another commit", (t) => {
  const result = rekeyed(t, {
    from: { "Actions/checkout@v7": { commit: OLD } },
    to: { [CHECKOUT]: checkoutAtTag },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n").sort(), [
    "Actions/checkout@v7: removed while the lock still uses it",
    `${CHECKOUT}: added while no changed entry started using it`,
  ]);
});

test("lock-changes refuses removing a key whose other-case twin was already in the lock", (t) => {
  const result = rekeyed(t, {
    from: {
      "Actions/checkout@v7": checkoutAtTag,
      [CHECKOUT]: checkoutAtTag,
    },
    to: { [CHECKOUT]: checkoutAtTag },
  });
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    "Actions/checkout@v7: removed while the lock still uses it",
  ]);
});

test("lock-changes takes only one removed key as renamed to one added key", (t) => {
  const result = rekeyed(t, {
    from: {
      "Actions/checkout@v7": checkoutAtTag,
      "ACTIONS/checkout@v7": checkoutAtTag,
    },
    to: { [CHECKOUT]: checkoutAtTag },
  });
  assert.equal(result.status, 1, result.stdout);
  const problems = result.stdout.trim().split("\n");
  assert.equal(problems.length, 1, result.stdout);
  assert.match(
    problems[0],
    /^a\w+\/checkout@v7: removed while the lock still uses it$/iu,
  );
});

test("lock-changes refuses removing a still-used entry while an unrelated key of the same name stays", (t) => {
  const workflows = { [WORKFLOW]: [CI, "Actions/checkout@v7"] };
  const staying = { "Actions/checkout@v7": checkoutAtTag };
  const before = renderLock({
    workflows,
    dependencies: {
      [CI]: { commit: OLD, uses: [CHECKOUT] },
      [CHECKOUT]: checkoutAtTag,
      ...staying,
    },
  });
  const after = renderLock({
    workflows,
    dependencies: { [CI]: { commit: NEW }, ...staying },
  });
  const result = compare(
    t,
    after,
    before,
    ["--official", POLICY],
    ciDeclares([]),
  );
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    `${CHECKOUT}: removed while the lock still uses it`,
  ]);
});

test("lock-changes refuses removing an entry a workflow of the lock still names", (t) => {
  const workflows = { [WORKFLOW]: [CI, CHECKOUT] };
  const before = renderLock({
    workflows,
    dependencies: {
      [CI]: { commit: OLD, uses: [CHECKOUT] },
      [CHECKOUT]: { commit: commits["actions/checkout"] },
    },
  });
  const after = renderLock({
    workflows,
    dependencies: { [CI]: { commit: NEW } },
  });
  const result = compare(
    t,
    after,
    before,
    ["--official", POLICY],
    ciDeclares([]),
  );
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    `${CHECKOUT}: removed while the lock still uses it`,
  ]);
});

test("lock-changes refuses removing an entry that a staying entry names in another case", (t) => {
  const workflows = { [WORKFLOW]: [CI, CODEQL] };
  const codeql = {
    commit: commits["github/codeql-action"],
    uses: ["Actions/Checkout@v7"],
  };
  const before = renderLock({
    workflows,
    dependencies: {
      [CI]: { commit: OLD, uses: [CHECKOUT] },
      [CHECKOUT]: { commit: commits["actions/checkout"] },
      [CODEQL]: codeql,
    },
  });
  const after = renderLock({
    workflows,
    dependencies: { [CI]: { commit: NEW }, [CODEQL]: codeql },
  });
  const result = compare(
    t,
    after,
    before,
    ["--official", POLICY],
    ciDeclares([]),
  );
  assert.equal(result.status, 1, result.stdout);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    `${CHECKOUT}: removed while the lock still uses it`,
  ]);
});

test("a lock key ends its repository at the first @, since a repository name holds none", () => {
  const { lockKey } = require(officialTags);
  assert.equal(lockKey("Actions/Checkout@Rel@1"), "actions/checkout@Rel@1");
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
      `      - uses: melodic-software/ci-workflows/${"../".repeat(3)}evil/repo/contents@main`,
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

test("lock-changes allows adding only declared added-workflow entries using existing dependencies", (t) => {
  const added = ".github/workflows/pr-automerge-dependabot-hosted.yml";
  const after = renderLock({
    ...COMMITTED,
    workflows: {
      ...COMMITTED.workflows,
      [added]: [CI],
    },
  });
  const rejectedWithoutFlag = compare(t, after);
  assert.equal(rejectedWithoutFlag.status, 1, rejectedWithoutFlag.stderr);
  assert.equal(
    rejectedWithoutFlag.stdout,
    "lines outside dependencies changed\n",
  );

  const accepted = compare(t, after, renderLock(COMMITTED), [
    "--added-workflow",
    added,
  ]);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);

  const alteredExisting = renderLock({
    ...COMMITTED,
    workflows: {
      [WORKFLOW]: [CI],
      [added]: [CI],
    },
  });
  const rejectedAltered = compare(t, alteredExisting, renderLock(COMMITTED), [
    "--added-workflow",
    added,
  ]);
  assert.equal(rejectedAltered.status, 1, rejectedAltered.stderr);
  assert.equal(rejectedAltered.stdout, "lines outside dependencies changed\n");

  const withUnexplainedDep = renderLock({
    workflows: {
      ...COMMITTED.workflows,
      [added]: [`some/action@${"c".repeat(40)}`],
    },
    dependencies: {
      ...COMMITTED.dependencies,
      [`some/action@${"c".repeat(40)}`]: { commit: NEW },
    },
  });
  const rejectedDep = compare(t, withUnexplainedDep, renderLock(COMMITTED), [
    "--added-workflow",
    added,
  ]);
  assert.equal(rejectedDep.status, 1, rejectedDep.stderr);
  assert.match(
    rejectedDep.stdout,
    new RegExp(`some/action@${"c".repeat(40)}: absent -> sha1-${NEW}`, "u"),
  );
});
