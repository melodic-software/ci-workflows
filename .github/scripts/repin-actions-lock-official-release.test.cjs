"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const {
  officialTags,
  WORKFLOW,
  CI,
  OLD,
  NEW,
  renderLock,
  MINUTE,
  DAY,
  published,
  checked,
  assertBlocked,
  commits,
  PINNED,
  CHECKOUT,
  CLAUDE,
  CODEQL,
  writePolicy,
  POLICY,
  officialLock,
  MOVED,
  advanceOfficial,
} = require("./repin-actions-lock-fixtures.cjs");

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
  assert.equal(
    result.output,
    "changed=true\nofficial-advanced=true\nfailure-classes=untrusted-tag\n",
  );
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
