"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const {
  actionsDir,
  WORKFLOW,
  CI,
  OLD,
  NEW,
  renderLock,
  assertBlocked,
  commits,
  PINNED,
  CHECKOUT,
  CLAUDE,
  CODEQL,
  UNREADABLE,
  THIRD,
  POLICY,
  officialLock,
  MOVED,
  advanceOfficial,
} = require("./repin-actions-lock-fixtures.cjs");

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
  assert.equal(result.output, "changed=true\nfailure-classes=tool-failure\n");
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
    "changed=true\nci-workflows-advanced=true\nofficial-advanced=true\nfailure-classes=api-error\n",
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
    "changed=true\nci-workflows-advanced=true\nofficial-advanced=true\nfailure-classes=untrusted-tag\n",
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
      "changed=true\nci-workflows-advanced=true\nofficial-advanced=true\nfailure-classes=untrusted-tag\n",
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

test("drifted ci-workflows incomplete-lockfile recovers cleanly even alongside a rewritten official tag", (t) => {
  const missingPin = `actions/setup-dotnet@${"d".repeat(40)}`;
  const result = advanceOfficial(
    t,
    { [CODEQL]: OLD },
    {
      rewritten: { [CHECKOUT]: "unreachable-pin" },
      incomplete: [{ dependency: missingPin, required_by: CI }],
      upstream: {
        ...MOVED,
        [CI]: { commit: NEW, uses: [missingPin] },
        [missingPin]: { commit: "d".repeat(40) },
      },
    },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /^::error::An official action's locked commit is not what its tag names/mu,
  );
  assert.equal(
    result.after,
    renderLock(
      officialLock(
        {
          [CI]: NEW,
          [CODEQL]: commits["github/codeql-action"],
          [missingPin]: "d".repeat(40),
        },
        { [CI]: [missingPin] },
      ),
    ),
  );
  assert.equal(
    result.output,
    "changed=true\nci-workflows-advanced=true\nofficial-advanced=true\nfailure-classes=untrusted-tag\n",
  );
});

test("rewritten-tags find prints the uses pattern and each official entry off its tag", () => {
  const dir = makeTemporaryDirectory("rewritten-tags-");
  const lockFile = path.join(dir, "actions.lock");
  const findingsFile = path.join(dir, "findings.json");
  const finding = {
    severity: "error",
    category: "unreachable-pin",
    dependency: CHECKOUT,
  };
  fs.writeFileSync(lockFile, renderLock(officialLock({})));
  fs.writeFileSync(findingsFile, JSON.stringify({ findings: [finding] }));
  const result = spawnSync(
    process.execPath,
    [
      path.join(actionsDir, "repin-actions-lock", "rewritten-tags.cjs"),
      "find",
      lockFile,
      POLICY,
      findingsFile,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const [pattern, ...keys] = result.stdout.trimEnd().split("\n");
  assert.match(pattern, /^uses:.*actions\/checkout/u);
  assert.deepEqual(keys, [CHECKOUT]);
});
