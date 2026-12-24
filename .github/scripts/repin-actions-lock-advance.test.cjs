"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  officialTags,
  LOCK,
  WORKFLOW,
  CI,
  OLD,
  NEW,
  SETUP,
  renderLock,
  MINUTE,
  published,
  COMMITTED,
  UPSTREAM,
  advance,
  assertBlocked,
  CHECKOUT,
  officialLock,
  MOVED,
  advanceOfficial,
  CLAUDE,
  UNREADABLE,
  POLICY,
} = require("./repin-actions-lock-fixtures.cjs");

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
  for (const options of [{}, { failVerifyCall: 1 }, { driftOn: "actions/checkout@v7" }]) {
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
    ...[outside, "/dev/zero", ".github/workflows/../y.yml"].map((name) => naming(name)),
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
  assertBlocked(advance(t, { failVerifyCall: 1 }), /the committed lock does not verify/u);
});

test("an advanced lock that does not verify blocks the change", (t) => {
  assertBlocked(advance(t, { failVerifyCall: 2 }), /the advanced lock does not verify/u);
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
      officialLock({ [CI]: NEW, [CHECKOUT]: null, [pinned]: "c".repeat(40) }, { [CI]: [pinned] }),
    ),
  );
  assert.ok(!result.api.some((url) => url.includes(".github/actions/x")), result.api.join("\n"));
});

test("the uses pattern ends a key at a flow-style comma or brace, and nowhere else", () => {
  const { usesPattern } = require(officialTags);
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

const workflowLines = fs
  .readFileSync(path.join(__dirname, "..", "workflows", "sync-standards.yml"), "utf8")
  .split(/\r?\n/u);
const syncSteps = workflowLines
  .filter((line) => line.startsWith("      - name: "))
  .map((line) => line.slice("      - name: ".length));

function stepBlock(name) {
  const start = workflowLines.indexOf(`      - name: ${name}`);
  const length = workflowLines.slice(start + 1).findIndex((line) => line.startsWith("      - "));
  return workflowLines.slice(start, length === -1 ? undefined : start + 1 + length).join("\n");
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
  assert.match(stepBlock("Advance the target's ci-workflows lock"), /continue-on-error: true/u);
  const last = syncSteps.at(-1);
  assert.equal(last, "Fail when the lock could not be advanced");
  const block = stepBlock(last);
  assert.match(block, /if: steps\.advance-lock\.outcome == 'failure'/u);
  assert.match(block, /uses: \$\/\.github\/actions\/report-lock-failure/u);
  assert.match(
    block,
    /failure-classes: \$\{\{ steps\.advance-lock\.outputs\.failure-classes \|\| 'tool-failure' \}\}/u,
  );
});

const reportScript = path.join(__dirname, "../actions/report-lock-failure/report.sh");
const FIXTURE_NAMES = /bump\.yml|setup-python|actions\/checkout|claude-code-action|anthropics/u;

function reportFailure(classes) {
  return spawnSync("bash", [reportScript], {
    encoding: "utf8",
    env: { ...process.env, FAILURE_CLASSES: classes },
  });
}

for (const [cause, failureClass, nextStep, fail] of [
  [
    "a ref that is gone",
    "missing-ref",
    /Fix: point that uses: line at one that exists/u,
    (t) =>
      advance(t, {
        failVerifyCall: 1,
        failVerifyFinding: { category: "ref-missing", dependency: CHECKOUT },
      }),
  ],
  [
    "a repository that is gone, whose use is then also not locked",
    "missing-ref",
    /together with the lock that gh actions-lock --no-narrow --no-interactive writes/u,
    (t) =>
      advance(t, {
        failVerifyCall: 1,
        failVerifyFinding: [
          { category: "not-pinned", dependency: CHECKOUT },
          { category: "repo-unavailable", dependency: CHECKOUT },
        ],
      }),
  ],
  ...["invalid-workflow", "local-action", "invalid-self-repository-ref"].map((category) => [
    `a file with the finding ${category}`,
    "invalid-workflow",
    /Fix: correct that file \(write \$\/ instead of \.\/ /u,
    (t) => advance(t, { failVerifyCall: 1, failVerifyFinding: { category } }),
  ]),
  [
    "a rewritten official tag",
    "untrusted-tag",
    /Fix: a person compares the locked commit/u,
    (t) =>
      advanceOfficial(t, { [CLAUDE]: OLD }, { rewritten: { [CLAUDE]: "tag-commit-mismatch" } }),
  ],
  [
    "a third-party tag that moves along",
    "untrusted-tag",
    /gh actions-lock --no-narrow --no-interactive --relock, .* check every changed commit/u,
    (t) => advance(t, { driftOn: CHECKOUT }),
  ],
  [
    "a lock that does not verify",
    "lock-mismatch",
    /Fix: in the target, restore the lock .* run gh actions-lock --no-narrow --no-interactive/u,
    (t) => advance(t, { failVerifyCall: 1 }),
  ],
  [
    "a lock the tool did not write",
    "lock-mismatch",
    /merge the result/u,
    (t) => advance(t, { quoted: false }),
  ],
  [
    "a repository that cannot be read",
    "api-error",
    /Fix: run the sync again once https:\/\/www\.githubstatus\.com/u,
    (t) => advanceOfficial(t, { [UNREADABLE]: OLD }),
  ],
  [
    "a check GitHub did not answer",
    "api-error",
    /look for a repository in the lock that was deleted or made private/u,
    (t) =>
      advance(t, {
        failVerifyCall: 2,
        failVerifyFinding: {
          category: "reachability-unknown",
          retryable: true,
          dependency: CHECKOUT,
        },
      }),
  ],
  [
    "a tool that crashes",
    "tool-failure",
    /Fix: run the sync again\. If it repeats, correct repin-actions-lock/u,
    (t) => advance(t, { failVerifyCall: 1, failVerifyFinding: null }),
  ],
]) {
  test(`${cause} is reported as ${failureClass} with its next step, unnamed`, (t) => {
    const result = fail(t);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.output, new RegExp(`^failure-classes=${failureClass}$`, "mu"));
    const report = reportFailure(failureClass);
    assert.equal(report.status, 1, report.stderr);
    const errors = report.stdout.split("\n").filter((line) => line.startsWith("::error::"));
    assert.equal(errors.length, 1, report.stdout);
    assert.match(errors[0], new RegExp(`\\(${failureClass}\\)`, "u"));
    assert.match(errors[0], nextStep);
    assert.match(errors[0], /Not a fix: editing actions\.lock by hand/u);
    assert.doesNotMatch(
      result.stdout + result.stderr + result.output + report.stdout,
      FIXTURE_NAMES,
    );
  });
}

test("a failed advance reports each class once, and an unknown class as a tool failure", (t) => {
  const both = advanceOfficial(
    t,
    {
      [UNREADABLE]: OLD,
      [CHECKOUT]: OLD,
      [CLAUDE]: OLD,
    },
    { rewritten: { [CLAUDE]: "tag-commit-mismatch" } },
  );
  assert.match(both.output, /^failure-classes=api-error untrusted-tag$/mu);
  const report = reportFailure("api-error untrusted-tag surprise");
  assert.deepEqual(report.stdout.match(/(?<=^::error::.*\()[a-z-]+(?=\))/gmu), [
    "api-error",
    "untrusted-tag",
    "tool-failure",
  ]);
});

test("a release that is only waiting out its cooldown reports no failure class", (t) => {
  const result = advanceOfficial(
    t,
    { [CHECKOUT]: OLD },
    { releases: { "actions/checkout v7.0.1": published(MINUTE) } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^::notice::/mu);
  assert.doesNotMatch(result.output, /failure-classes/u);
});

test("a newly synced managed workflow is registered in the lock and advances cleanly", (t) => {
  const added = ".github/workflows/pr-automerge-dependabot-hosted.yml";
  const result = advance(t, {
    files: {
      [added]: [
        "jobs:",
        "  automerge:",
        "    uses: melodic-software/ci-workflows/.github/workflows/pr-automerge-dependabot.yml@main",
        "",
      ].join("\n"),
    },
    managedWorkflows: [added],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      workflows: {
        ...COMMITTED.workflows,
        [added]: [CI],
      },
      dependencies: {
        ...COMMITTED.dependencies,
        [CI]: { commit: NEW, uses: [SETUP] },
      },
    }),
  );
  assert.match(result.output, /^changed=true$/mu);
});

test("a workflow the sync renamed changes its name in the lock", (t) => {
  const retired = ".github/workflows/on-review-hosted.yml";
  const added = ".github/workflows/on-review.yml";
  const committed = {
    ...COMMITTED,
    workflows: { ...COMMITTED.workflows, [retired]: [CI] },
  };
  const options = {
    committed,
    files: { [added]: `steps:\n  - uses: ${CI}\n` },
    managedWorkflows: [added],
  };
  const result = advance(t, { ...options, retiredWorkflows: [retired] });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      workflows: { ...COMMITTED.workflows, [added]: [CI] },
      dependencies: {
        ...COMMITTED.dependencies,
        [CI]: { commit: NEW, uses: [SETUP] },
      },
    }),
  );
});

test("a synced workflow that stops or starts using an action gets a matching lock entry", (t) => {
  const review = ".github/workflows/on-review.yml";
  const call = `jobs:\n  a:\n    uses: some/caller/.github/workflows/x.yml\n`;
  const step = `jobs:\n  a:\n    steps:\n      - uses: ${CI}\n`;
  for (const [listed, text, expected] of [
    [[CI], call, []],
    [[CHECKOUT], step, [CI]],
  ]) {
    const committed = {
      ...COMMITTED,
      workflows: { ...COMMITTED.workflows, [review]: listed },
    };
    const options = { committed, files: { [review]: text } };
    const synced = advance(t, { ...options, managedWorkflows: [review] });
    assert.equal(synced.status, 0, synced.stderr);
    assert.equal(
      synced.after,
      renderLock({
        workflows: { ...COMMITTED.workflows, [review]: expected },
        dependencies: {
          ...COMMITTED.dependencies,
          [CI]: { commit: NEW, uses: [SETUP] },
        },
      }),
    );
    assert.match(synced.output, /^changed=true$/mu);
  }
});

test("a synced workflow that was the only user of an action takes it out of the lock", (t) => {
  const review = ".github/workflows/on-review.yml";
  const third = `some/tool@${"b".repeat(40)}`;
  const committed = {
    workflows: { [review]: [CHECKOUT, CI, third] },
    dependencies: {
      [CHECKOUT]: { commit: OLD },
      [CI]: { commit: OLD },
      [third]: { commit: "b".repeat(40) },
    },
  };
  const result = advance(t, {
    committed,
    upstream: { [third]: { commit: "b".repeat(40) } },
    policy: POLICY,
    files: { [review]: `jobs:\n  a:\n    steps:\n      - uses: ${third}\n` },
    managedWorkflows: [review],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      workflows: { [review]: [third] },
      dependencies: { [third]: committed.dependencies[third] },
    }),
  );
});

test("a synced workflow keeps the locked commit of a moved tag that only it uses", (t) => {
  const review = ".github/workflows/on-review.yml";
  const tool = "other/tool@v1";
  const committed = {
    workflows: { ...COMMITTED.workflows, [review]: [CI, tool] },
    dependencies: { ...COMMITTED.dependencies, [tool]: { commit: OLD } },
  };
  const result = advance(t, {
    committed,
    upstream: { ...UPSTREAM, [tool]: { commit: NEW } },
    files: { [review]: `jobs:\n  a:\n    steps:\n      - uses: ${tool}\n` },
    managedWorkflows: [review],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      workflows: { ...COMMITTED.workflows, [review]: [tool] },
      dependencies: {
        ...committed.dependencies,
        [CI]: { commit: NEW, uses: [SETUP] },
      },
    }),
  );
});

test("a synced workflow that adds a movable third-party action leaves the lock as it was", (t) => {
  const review = ".github/workflows/on-review.yml";
  const result = advance(t, {
    committed: {
      ...COMMITTED,
      workflows: { ...COMMITTED.workflows, [review]: [CI] },
    },
    upstream: { ...UPSTREAM, "other/tool@v1": { commit: NEW } },
    files: {
      [review]: "jobs:\n  a:\n    steps:\n      - uses: other/tool@v1\n",
    },
    managedWorkflows: [review],
  });
  assertBlocked(result, /updating the changed workflows changed more than their entries/u);
});

test("a workflow that the sync does not manage and that left its lock entry blocks the advance", (t) => {
  const local = ".github/workflows/local.yml";
  const result = advance(t, {
    committed: {
      ...COMMITTED,
      workflows: { ...COMMITTED.workflows, [local]: [CI] },
    },
    files: {
      [local]: `jobs:\n  a:\n    steps:\n      - uses: some/action@v1\n`,
    },
    managedWorkflows: [WORKFLOW],
  });
  assertBlocked(result, /the committed lock does not verify/u);
});

test("a retired workflow takes the official action that only it used out of the lock", (t) => {
  const retired = ".github/workflows/on-review-hosted.yml";
  const committed = officialLock({ [CLAUDE]: OLD });
  committed.workflows = { [WORKFLOW]: [CHECKOUT, CI], [retired]: [CLAUDE] };
  const result = advanceOfficial(t, {}, { committed, retiredWorkflows: [retired] });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.after.includes(CHECKOUT));
  assert.ok(!result.after.includes(retired));
  assert.ok(!result.after.includes(CLAUDE));
});

test("a retired workflow that the sync did not delete keeps its lock entry", (t) => {
  const kept = ".github/workflows/on-review-hosted.yml";
  const committed = {
    ...COMMITTED,
    workflows: { ...COMMITTED.workflows, [kept]: [CI] },
  };
  const result = advance(t, {
    committed,
    files: { [kept]: `steps:\n  - uses: ${CI}\n` },
    retiredWorkflows: [kept],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.after.includes(`'${kept}':`));
});

test("registering newly synced workflows keeps the locked commit of a moved tag they share", (t) => {
  const steps = ".github/workflows/on-review.yml";
  const calls = ".github/workflows/on-schedule.yml";
  const result = advance(t, {
    files: {
      [steps]: `jobs:\n  a:\n    steps:\n      - uses: ${CHECKOUT}\n      - uses: ${CI}\n`,
      [calls]: "on: push\n",
    },
    managedWorkflows: [steps, calls],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      workflows: {
        ...COMMITTED.workflows,
        [steps]: [CHECKOUT, CI],
        [calls]: [],
      },
      dependencies: {
        ...COMMITTED.dependencies,
        [CI]: { commit: NEW, uses: [SETUP] },
      },
    }),
  );
});

test("a newly synced workflow brings what its ci-workflows action uses, whether the lock is behind or current", (t) => {
  const added = ".github/workflows/on-links.yml";
  const action = "melodic-software/ci-workflows/.github/actions/links";
  const cache = `actions/cache@${"c".repeat(40)}`;
  const upstream = { ...UPSTREAM, [cache]: { commit: "c".repeat(40) } };
  for (const commit of [OLD, NEW]) {
    const result = advance(t, {
      committed: {
        ...COMMITTED,
        dependencies: {
          ...COMMITTED.dependencies,
          [CI]: { commit, uses: [SETUP] },
        },
      },
      upstream,
      nestedUses: { [action]: [cache] },
      files: { [added]: `steps:\n  - uses: ${action}@main\n` },
      managedWorkflows: [added],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.after,
      renderLock({
        workflows: { ...COMMITTED.workflows, [added]: [CI] },
        dependencies: {
          ...COMMITTED.dependencies,
          [CI]: { commit: NEW, uses: [SETUP, cache] },
          [cache]: upstream[cache],
        },
      }),
    );
  }
});

test("a newly synced workflow registers when ci-workflows main moves again during the run", (t) => {
  const added = ".github/workflows/on-schedule.yml";
  const latest = "3".repeat(40);
  const result = advance(t, {
    files: { [added]: `steps:\n  - uses: ${CI}\n` },
    managedWorkflows: [added],
    upstreamFromFirstReadOf: { [added]: { [CI]: { commit: latest, uses: [SETUP] } } },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
  assert.equal(
    result.after,
    renderLock({
      workflows: { ...COMMITTED.workflows, [added]: [CI] },
      dependencies: { ...COMMITTED.dependencies, [CI]: { commit: latest, uses: [SETUP] } },
    }),
  );
});

test("a synced workflow that cannot register is reported once and stays out of the lock", (t) => {
  const added = ".github/workflows/on-schedule.yml";
  const other = "other/tool@v1";
  const result = advance(t, {
    files: { [added]: `steps:\n  - uses: ${CI}\n  - uses: ${other}\n` },
    managedWorkflows: [added],
    upstream: { ...UPSTREAM, [other]: { commit: NEW } },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.match(/registering the synced workflows changed more/gu)?.length, 1);
  assert.match(result.output, /^failure-classes=untrusted-tag$/mu);
  assert.match(result.output, /^ci-workflows-advanced=true$/mu);
  assert.ok(!result.after.includes(added));
});

test("a refused ci-workflows head is tried and reported once while a synced workflow is added", (t) => {
  const added = ".github/workflows/on-schedule.yml";
  const other = "other/tool@v1";
  const result = advance(t, {
    files: { [added]: `steps:\n  - uses: ${CI}\n` },
    managedWorkflows: [added],
    upstream: {
      ...UPSTREAM,
      [CI]: { commit: NEW, uses: [SETUP, other] },
      [other]: { commit: NEW },
    },
  });
  assertBlocked(result, /changes more than melodic-software/u);
  assert.equal(result.stderr.match(/changes more than melodic-software/gu).length, 1);
  assert.match(result.output, /^failure-classes=lock-mismatch untrusted-tag$/mu);
});

test("a newly synced workflow registers while an official action ci-workflows uses still waits", (t) => {
  const added = ".github/workflows/on-schedule.yml";
  const result = advanceOfficial(
    t,
    { [CHECKOUT]: OLD },
    {
      uses: { [CI]: [CHECKOUT] },
      files: {
        [WORKFLOW]: `steps:\n  - uses: ${CI}\n`,
        [added]: `steps:\n  - uses: ${CI}\n`,
      },
      managedWorkflows: [added],
      upstream: { ...MOVED, [CI]: { commit: NEW, uses: [CHECKOUT] } },
      releases: { "actions/checkout v7.0.1": published(MINUTE) },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.after,
    renderLock({
      workflows: { [WORKFLOW]: [CI], [added]: [CI] },
      dependencies: {
        [CI]: { commit: NEW, uses: [CHECKOUT] },
        [CHECKOUT]: { commit: OLD },
      },
    }),
  );
});

test("an already-drifted ci-workflows entry with incomplete-lockfile recovers and advances cleanly", (t) => {
  const missingPin = `actions/setup-dotnet@${"d".repeat(40)}`;
  const nextUpstream = {
    ...UPSTREAM,
    [CI]: { commit: NEW, uses: [SETUP, missingPin] },
    [missingPin]: { commit: "d".repeat(40) },
  };
  const result = advance(t, {
    upstream: nextUpstream,
    incomplete: [{ dependency: missingPin, required_by: CI }],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "changed=true\nci-workflows-advanced=true\n");
  assert.equal(
    result.after,
    renderLock({
      ...COMMITTED,
      dependencies: {
        ...COMMITTED.dependencies,
        [CI]: { commit: NEW, uses: [SETUP, missingPin] },
        [missingPin]: { commit: "d".repeat(40) },
      },
    }),
  );
});

test("an incomplete-lockfile error on a third-party or SHA-pinned entry still blocks the change", (t) => {
  const missingPin = `actions/setup-dotnet@${"d".repeat(40)}`;
  const thirdParty = "some/action@v1";
  const thirdPartyResult = advance(t, {
    committed: {
      workflows: { [WORKFLOW]: [thirdParty, CI] },
      dependencies: {
        [thirdParty]: { commit: OLD },
        [CI]: { commit: OLD, uses: [SETUP] },
        [SETUP]: { commit: "a".repeat(40) },
      },
    },
    steps: [thirdParty],
    incomplete: [{ dependency: missingPin, required_by: thirdParty }],
  });
  assertBlocked(thirdPartyResult, /the committed lock does not verify/u);

  const pinnedOwn = `melodic-software/ci-workflows@${OLD}`;
  const pinnedOwnResult = advance(t, {
    committed: {
      workflows: { [WORKFLOW]: [pinnedOwn] },
      dependencies: { [pinnedOwn]: { commit: OLD } },
    },
    files: {
      [WORKFLOW]: `jobs:\n  bump:\n    steps:\n      - uses: melodic-software/ci-workflows/.github/actions/bump-versions@${OLD}\n`,
    },
    incomplete: [{ dependency: missingPin, required_by: pinnedOwn }],
  });
  assertBlocked(pinnedOwnResult, /the committed lock does not verify/u);
});
