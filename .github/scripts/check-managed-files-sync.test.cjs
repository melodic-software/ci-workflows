"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  HEAD_SHA,
  SOURCE_SHA,
  TARGET,
  commit,
  dependabotCommit,
  fixture,
  git,
  spawnScript,
  keepToolAtBase,
  write,
} = require("./check-managed-files-fixtures.cjs");
const { commitFiles, writeFiles } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const {
  dependabotMode,
  verifySyncCommits,
} = require("../actions/check-managed-files/sync-commits.cjs");

function fakeGithub({ commits, listError } = {}) {
  return {
    rest: { pulls: { listCommits: "pulls.listCommits" } },
    paginate: async (method, params) => {
      assert.equal(method, "pulls.listCommits");
      assert.equal(params.pull_number, 7);
      if (listError) throw listError;
      return commits;
    },
  };
}

async function runCommits(github) {
  const core = {
    errors: [],
    failed: undefined,
    outputs: {},
    setOutput(name, value) {
      this.outputs[name] = value;
    },
    error(message) {
      this.errors.push(message);
    },
    setFailed(message) {
      this.failed = message;
    },
  };
  const passed = await verifySyncCommits({
    github,
    core,
    owner: "melodic-software",
    repo: "example",
    pullNumber: 7,
    headSha: HEAD_SHA,
  });
  return { core, passed };
}

function assertFailed({ core, passed }, ...fragments) {
  assert.equal(passed, false);
  assert.match(core.failed, /Re-run the standards sync/u);
  assert.match(core.failed, /do not hand-edit/u);
  const all = core.errors.join("\n");
  for (const fragment of fragments) assert.ok(all.includes(fragment), all);
}

test("a sync commit matching the live identity passes", async () => {
  const { core, passed } = await runCommits(fakeGithub({ commits: [commit(HEAD_SHA)] }));
  assert.equal(passed, true);
  assert.equal(core.failed, undefined);
  assert.deepEqual(core.errors, []);
  assert.deepEqual(core.outputs, { "sync-source": SOURCE_SHA });
});

test("a sync commit whose message names no standards commit fails", async () => {
  const result = await runCommits(
    fakeGithub({ commits: [commit(HEAD_SHA, { message: "chore: sync standards components" })] }),
  );
  assertFailed(result, `commit ${HEAD_SHA}: its message names no standards commit`);
  assert.deepEqual(result.core.outputs, {});
});

test("a commit authored by anyone but the sync App fails, named", async () => {
  const other = "1111111111111111111111111111111111111111";
  const result = await runCommits(
    fakeGithub({ commits: [commit(other, { login: "some-contributor" }), commit(HEAD_SHA)] }),
  );
  assertFailed(result, `commit ${other}: author some-contributor`);
});

test("a commit with no linked GitHub account fails", async () => {
  assertFailed(
    await runCommits(fakeGithub({ commits: [commit(HEAD_SHA, { login: null })] })),
    `commit ${HEAD_SHA}: author (no GitHub account)`,
  );
});

test("the bot login with another author email fails", async () => {
  assertFailed(
    await runCommits(fakeGithub({ commits: [commit(HEAD_SHA, { email: "someone@example.com" })] })),
    `commit ${HEAD_SHA}: author email someone@example.com`,
  );
});

test("a verified commit with a committer other than web-flow fails", async () => {
  assertFailed(
    await runCommits(
      fakeGithub({ commits: [commit(HEAD_SHA, { committer: "some-contributor" })] }),
    ),
    `commit ${HEAD_SHA}: committer some-contributor, not web-flow`,
  );
});

test("an unverified commit fails, named", async () => {
  assertFailed(
    await runCommits(
      fakeGithub({ commits: [commit(HEAD_SHA, { verified: false, reason: "unsigned" })] }),
    ),
    `commit ${HEAD_SHA}: signature verified=false, reason unsigned`,
  );
});

test("a verified commit whose reason is not valid fails", async () => {
  assertFailed(
    await runCommits(fakeGithub({ commits: [commit(HEAD_SHA, { reason: "unknown_key" })] })),
    `commit ${HEAD_SHA}: signature verified=true, reason unknown_key`,
  );
});

test("a listed head other than the checked head fails", async () => {
  const moved = "3333333333333333333333333333333333333333";
  assertFailed(
    await runCommits(fakeGithub({ commits: [commit(moved)] })),
    `the last listed commit ${moved} is not the checked head ${HEAD_SHA}`,
  );
});

test("an empty or capped commit list fails", async () => {
  assertFailed(await runCommits(fakeGithub({ commits: [] })), "the PR lists no commits");
  const many = Array.from({ length: 249 }, (_, i) => commit(i.toString(16).padStart(40, "0")));
  assertFailed(
    await runCommits(fakeGithub({ commits: [...many, commit(HEAD_SHA)] })),
    "the PR lists 250 commits",
  );
});

test("an unreadable commit list fails", async () => {
  const { passed, core } = await runCommits(
    fakeGithub({ listError: new Error("Resource not accessible") }),
  );
  assert.equal(passed, false);
  assert.match(core.errors.join("\n"), /could not list the PR's commits: Resource not accessible/u);
  assert.match(core.failed, /could not be read, .* Fix: re-run this job\. /u);
});

const verify = (fx, overrides) => spawnScript(fx, "verify-sync.sh", overrides);

function assertRejected(result, sha, ...fragments) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stderr.includes(sha), result.stderr);
  assert.match(result.stderr, /Re-run the standards sync/u);
  assert.match(result.stderr, /do not hand-edit/u);
  for (const f of fragments) assert.ok(result.stderr.includes(f), result.stderr);
}

test("a faithful sync's content passes and leaves no scratch worktree", () => {
  const fx = fixture();
  const result = verify(fx);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`main@${fx.sha} exactly`, "u"));
  const worktrees = git(fx.target, "worktree", "list");
  assert.equal(worktrees.split("\n").length, 1, worktrees);
});

const LIST = "shared-files.json";
const STARTER = "shared-files.mjs";
const FETCH_TOOL = "components/shared-files/fetch-shared-files.mjs";
const ORIGINAL = 'throw new Error("the PR starter ran");\n';
const UPDATED = 'throw new Error("the updated starter ran");\n';
const UNMERGED = "f".repeat(40);
const CHECKED = "checked.json";
const COMMAND = "check-commits";
const OFF_BRANCH = "not on the default branch";
const WRONG_STARTER = `${STARTER} differs from the original`;
const CHECK_COMMITS = `import fs from "node:fs";
import path from "node:path";
export function run(root, commands, { earlierList }) {
  const read = name => fs.readFileSync(path.join(root, name), "utf8");
  const list = JSON.parse(read("${LIST}"));
  const starter = fs.existsSync(path.join(root, "${STARTER}")) ? read("${STARTER}") : undefined;
  fs.writeFileSync(new URL("${CHECKED}", import.meta.url), JSON.stringify({ commands, list, starter, earlierList }));
  fs.mkdirSync(path.join(root, ".shared-files", ".tool"), { recursive: true });
  if ([list.tool, ...list.homes].some(entry => entry?.commit === "${UNMERGED}")) {
    process.stderr.write("${OFF_BRANCH}");
    return 1;
  }
  if (list.tool && starter !== ${JSON.stringify(ORIGINAL)} && starter !== ${JSON.stringify(UPDATED)}) {
    process.stderr.write("${WRONG_STARTER}");
    return 1;
  }
  return 0;
}`;

function listAt(tool = SOURCE_SHA, home = SOURCE_SHA) {
  const owner = "https://github.com/melodic-software";
  return JSON.stringify({
    tool: { repository: `${owner}/standards`, commit: tool, path: FETCH_TOOL },
    homes: [{ repository: `${owner}/tools`, commit: home, to: "vendor", paths: ["src"] }],
  });
}

const HOME_UPDATE = listAt(SOURCE_SHA, HEAD_SHA);
const TOOL_UPDATE = listAt(HEAD_SHA);
const BASE_FILES = { [LIST]: listAt(), [STARTER]: ORIGINAL };
const TOOL_AND_STARTER = { [LIST]: TOOL_UPDATE, [STARTER]: UPDATED };

function sharedFixture(changes, base = BASE_FILES) {
  return fixture({
    mutateStandards: (root) => write(root, FETCH_TOOL, CHECK_COMMITS),
    mutateBase: (root) => writeFiles(root, { [FETCH_TOOL]: ORIGINAL, ...base }),
    mutateHead: (root) => writeFiles(root, changes),
  });
}

const checked = (fx) => path.join(fx.standards, path.dirname(FETCH_TOOL), CHECKED);

for (const [name, list, starter] of [
  ["a home", HOME_UPDATE, ORIGINAL],
  ["the tool alone", TOOL_UPDATE, ORIGINAL],
  ["the tool and its starter", TOOL_UPDATE, UPDATED],
]) {
  test(`a shared files update to ${name} gives the trusted tool the two head files and the earlier list`, () => {
    const fx = sharedFixture({ [LIST]: list, [STARTER]: starter });
    git(fx.target, "switch", "--quiet", "--detach", fx.base);
    const base = commitFiles(fx.target, { [LIST]: "newer base" });
    const result = verify(fx, { BASE_REF: base });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(checked(fx))), {
      commands: [COMMAND],
      list: JSON.parse(list),
      starter,
      earlierList: BASE_FILES[LIST],
    });
  });
}

const withoutTool = (text) => JSON.stringify({ ...JSON.parse(text), tool: undefined });
const LIST_ONLY = { [LIST]: withoutTool(BASE_FILES[LIST]) };

test("a shared files update passes in a repository that has the list without a starter", () => {
  const list = withoutTool(HOME_UPDATE);
  const fx = sharedFixture({ [LIST]: list }, LIST_ONLY);
  const result = verify(fx);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(checked(fx))), {
    commands: [COMMAND],
    list: JSON.parse(list),
    earlierList: LIST_ONLY[LIST],
  });
});

test("the sync cannot add a starter to a list without one", () => {
  const fx = sharedFixture({ [LIST]: withoutTool(HOME_UPDATE), [STARTER]: UPDATED }, LIST_ONLY);
  assertRejected(verify(fx), fx.sha, STARTER, "sync can only modify existing root files");
});

test("shared files refuse a list whose named tool has no starter", () => {
  const fx = sharedFixture({ [LIST]: HOME_UPDATE }, { [LIST]: BASE_FILES[LIST] });
  assertRejected(verify(fx), fx.sha, `  - ${LIST}:`, WRONG_STARTER);
});

const outside = (text) => text.replace("/tools", "/outside");
const starterProblem = `${STARTER} changed without a change to tool.commit`;
for (const [name, changes, reason, base] of [
  ["a starter alone", { [STARTER]: UPDATED }, starterProblem],
  ["a starter beside a home update", { [LIST]: HOME_UPDATE, [STARTER]: UPDATED }, starterProblem],
  ["a tool path edit", { [LIST]: HOME_UPDATE.replace(FETCH_TOOL, "other") }, "only the commit"],
  ["a malformed list", { [LIST]: "{" }, "invalid"],
  ["a short commit", { [LIST]: listAt("abc") }, "40 hex"],
  [
    "a change outside the allowlist",
    { [LIST]: outside(HOME_UPDATE) },
    "allowlist",
    { ...BASE_FILES, [LIST]: outside(BASE_FILES[LIST]) },
  ],
]) {
  test(`shared files reject ${name} before running the tool`, () => {
    const fx = sharedFixture(changes, base);
    assertRejected(verify(fx), fx.sha, LIST, reason);
    assert.equal(fs.existsSync(checked(fx)), false);
  });
}

for (const [name, changes, reason] of [
  ["an unmerged home", { [LIST]: listAt(SOURCE_SHA, UNMERGED) }, OFF_BRANCH],
  ["an unmerged tool", { [LIST]: listAt(UNMERGED) }, OFF_BRANCH],
  ["a changed starter that differs", { [LIST]: TOOL_UPDATE, [STARTER]: "wrong" }, WRONG_STARTER],
]) {
  test(`shared files report the trusted tool's refusal of ${name}`, () => {
    const fx = sharedFixture(changes);
    assertRejected(verify(fx), fx.sha, `  - ${LIST}:`, reason);
  });
}

test("shared files fail closed when the trusted tool is absent", () => {
  const fx = fixture({
    mutateBase: (root) => writeFiles(root, { ...BASE_FILES, [FETCH_TOOL]: CHECK_COMMITS }),
    mutateHead: (root) => write(root, LIST, HOME_UPDATE),
  });
  assertRejected(verify(fx), fx.sha, LIST, COMMAND, "Cannot find module");
});

test("shared files need an explicit success from check-commits", () => {
  const fx = sharedFixture({ [LIST]: HOME_UPDATE });
  write(fx.standards, FETCH_TOOL, "export function run() {}");
  assertRejected(verify(fx), fx.sha, LIST, COMMAND);
});

test("a valid shared files update leaves unrelated path and apply checks in force", () => {
  const fx = sharedFixture({
    ...TOOL_AND_STARTER,
    "README.md": "extra",
    "managed/config.txt": "edited",
  });
  const result = verify(fx);
  assertRejected(
    result,
    fx.sha,
    "README.md: not a managed destination",
    "managed/config.txt: differs from apply",
  );
  assert.ok(fs.existsSync(checked(fx)));
});

for (const [name, base, head, prefix] of [
  ["additions", {}, BASE_FILES, ""],
  ["deletions", BASE_FILES, { [LIST]: null, [STARTER]: null }, ""],
  ["nested edits", BASE_FILES, TOOL_AND_STARTER, "sub/"],
]) {
  test(`shared files refuse ${name} at both paths`, () => {
    const files = (entries) =>
      Object.fromEntries(Object.entries(entries).map(([key, value]) => [prefix + key, value]));
    const fx = sharedFixture(files(head), files(base));
    const errors = Object.keys(head).map(
      (key) => `${prefix}${key}: sync can only modify existing root files`,
    );
    assertRejected(verify(fx), fx.sha, ...errors);
  });
}

test("shared files keep their modes and must both be regular files", () => {
  const fx = sharedFixture({
    [LIST]: HOME_UPDATE,
    [STARTER]: (file) => fs.symlinkSync("README.md", file),
  });
  assertRejected(verify(fx), fx.sha, STARTER, "regular file");
  const executable = sharedFixture({
    [LIST]: (file) => fs.writeFileSync(file, HOME_UPDATE, { mode: 0o755 }),
  });
  assertRejected(verify(executable), executable.sha, LIST, "mode");
});

test("content of another standards commit than the checked-out one fails", () => {
  const fx = fixture({ mutateStandards: (s) => write(s, "src/config.txt", "config v3\n") });
  assertRejected(verify(fx), fx.sha, `managed/config.txt: differs from apply at ${fx.sha}`);
});

test("a changed path outside the managed destinations fails, named", () => {
  const fx = fixture({
    mutateHead: (t) => {
      write(t, "README.md", "edited\n");
      write(t, "extra/new.txt", "new\n");
    },
  });
  assertRejected(
    verify(fx),
    fx.sha,
    `README.md: not a managed destination for ${TARGET}`,
    `extra/new.txt: not a managed destination for ${TARGET}`,
  );
});

test("a deletion fails, named", () => {
  const fx = fixture({ mutateHead: (t) => fs.rmSync(path.join(t, "README.md")) });
  assertRejected(verify(fx), fx.sha, "README.md: deleted; sync never deletes");
});

const retireOld = (s) =>
  fs.appendFileSync(path.join(s, "fixture-map.tsv"), `${TARGET}\t-\tmanaged/old.txt\n`);

test("a deletion of a path retired-paths lists passes", () => {
  const fx = fixture({
    mutateStandards: retireOld,
    mutateBase: (t) => write(t, "managed/old.txt", "old\n"),
    mutateHead: (t) => fs.rmSync(path.join(t, "managed/old.txt")),
  });
  const result = verify(fx);
  assert.equal(result.status, 0, result.stderr);
});

test("a deletion beside a retired path still fails, named", () => {
  const fx = fixture({
    mutateStandards: retireOld,
    mutateBase: (t) => write(t, "managed/old.txt", "old\n"),
    mutateHead: (t) => {
      fs.rmSync(path.join(t, "managed/old.txt"));
      fs.rmSync(path.join(t, "README.md"));
    },
  });
  const result = verify(fx);
  assertRejected(result, fx.sha, "README.md: deleted; sync never deletes");
  assert.ok(!result.stderr.includes("managed/old.txt"), result.stderr);
});

test("a sync PR keeping a retired path fails", () => {
  const fx = fixture({
    mutateStandards: retireOld,
    mutateBase: (t) => write(t, "managed/old.txt", "old\n"),
  });
  assertRejected(verify(fx), fx.sha, `managed/old.txt: differs from apply at ${fx.sha}`);
});

test("a rename fails on both of its paths, named", () => {
  const fx = fixture({
    mutateHead: (t) => fs.renameSync(path.join(t, "README.md"), path.join(t, "docs.md")),
  });
  assertRejected(
    verify(fx),
    fx.sha,
    "README.md: deleted; sync never deletes",
    `docs.md: not a managed destination for ${TARGET}`,
  );
});

test("a move from a retired path to a managed one with the same bytes passes", () => {
  const fx = fixture({
    mutateStandards: (s) => {
      retireOld(s);
      write(s, "src/new.txt", "old\n");
      fs.appendFileSync(
        path.join(s, "fixture-map.tsv"),
        `${TARGET}\tsrc/new.txt\tmanaged/new.txt\n`,
      );
    },
    mutateBase: (t) => write(t, "managed/old.txt", "old\n"),
    mutateHead: (t) =>
      fs.renameSync(path.join(t, "managed/old.txt"), path.join(t, "managed/new.txt")),
  });
  const result = verify(fx);
  assert.equal(result.status, 0, result.stderr);
});

test("managed bytes that differ from apply fail, named", () => {
  const fx = fixture({ mutateHead: (t) => write(t, "managed/config.txt", "config v2 tampered\n") });
  assertRejected(verify(fx), fx.sha, `managed/config.txt: differs from apply at ${fx.sha}`);
});

test("a managed mode that differs from apply fails, named", () => {
  const fx = fixture({ mutateHead: (t) => fs.chmodSync(path.join(t, "managed/tool.sh"), 0o644) });
  assertRejected(verify(fx), fx.sha, `managed/tool.sh: differs from apply at ${fx.sha}`);
});

test("a managed file the head omits under a gitignore rule fails", () => {
  const fx = fixture({
    mutateBase: (t) => write(t, ".gitignore", "managed/new.txt\n"),
    mutateStandards: (s) => {
      write(s, "src/new.txt", "new\n");
      fs.appendFileSync(
        path.join(s, "fixture-map.tsv"),
        `${TARGET}\tsrc/new.txt\tmanaged/new.txt\n`,
      );
    },
  });
  assertRejected(verify(fx), fx.sha, `managed/new.txt: differs from apply at ${fx.sha} (!!)`);
});

test("standards main without sync-manifest.mjs fails", () => {
  const fx = fixture({
    mutateStandards: (s) => fs.rmSync(path.join(s, "distribution/sync-manifest.mjs")),
  });
  assertRejected(verify(fx), fx.sha, `standards@${fx.sha} has no distribution/sync-manifest.mjs`);
});

test("a standards root that is not a Git checkout fails", () => {
  const fx = fixture();
  const empty = path.join(fx.dir, "empty");
  fs.mkdirSync(empty);
  assertRejected(
    verify(fx, { STANDARDS_ROOT: empty }),
    "standards main at an unknown commit",
    `could not resolve the standards checkout at ${empty}`,
  );
});

test("a target the manifest does not manage fails", () => {
  const fx = fixture();
  assertRejected(
    verify(fx, { REPOSITORY: "melodic-software/other" }),
    fx.sha,
    "melodic-software/other is not a sync-manifest target at this SHA",
  );
});

test("a hand-edit points at the sync workflow, not a label", () => {
  const fx = fixture();
  const result = spawnScript(fx, "run.sh");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /managed\/config\.txt/u);
  assert.match(result.stderr, /opened by the sync workflow/u);
  assert.match(result.stderr, /verified automatically/u);
  assert.doesNotMatch(result.stderr, /label the PR/u);
});

for (const [listing, filter, message] of [
  ["changed", "ACDMRTUXB", /failed to diff/u],
  ["deleted", "D", /failed to list the files that .* deletes/u],
]) {
  test(`a failed listing of the ${listing} files fails the hand-edit check`, () => {
    const fx = fixture({ mutateHead: keepToolAtBase });
    const bin = path.join(makeTemporaryDirectory("managed-files-git-"), "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!/usr/bin/env bash
[[ " $* " != *" --diff-filter=${filter} "* ]] || exit 128
PATH="\${PATH#*:}" exec git "$@"
`,
      { mode: 0o755 },
    );
    const result = spawnScript(fx, "run.sh", { PATH: `${bin}:${process.env.PATH}` });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, message);
  });
}

test("deleting only a managed file fails the hand-edit check", () => {
  const fx = fixture({
    mutateHead: (target) => {
      keepToolAtBase(target);
      fs.rmSync(path.join(target, "managed/config.txt"));
    },
  });
  const result = spawnScript(fx, "run.sh");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /- managed\/config\.txt/u);
  assert.doesNotMatch(result.stderr, /managed\/tool\.sh/u);
});

test("renaming a managed file reports its old path", () => {
  const body = "line of managed config\n".repeat(20);
  const fx = fixture({
    mutateBase: (target) => write(target, "managed/config.txt", body),
    mutateHead: (target) => {
      keepToolAtBase(target);
      fs.rmSync(path.join(target, "managed/config.txt"));
      write(target, "other/config.txt", body);
    },
  });
  const result = spawnScript(fx, "run.sh");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /- managed\/config\.txt/u);
});

const enroll = (repository) => (standards) =>
  fs.appendFileSync(
    path.join(standards, "fixture-map.tsv"),
    `${repository}\tsrc/config.txt\tmanaged/other.txt\n`,
  );

test("a repository of the standards owner fails until the manifest lists it", () => {
  for (const REPOSITORY of [
    "melodic-software/new-repository",
    "melodic-software/standards-tools",
    "Melodic-Software/New-Repository",
  ]) {
    const unlisted = spawnScript(fixture(), "run.sh", { REPOSITORY });
    assert.equal(unlisted.status, 1, unlisted.stdout + unlisted.stderr);
    assert.ok(unlisted.stderr.startsWith(`::error::${REPOSITORY} is not listed`), unlisted.stderr);
    assert.match(
      unlisted.stderr,
      /%0AFix: add it under targets in distribution\/sync-manifest\.yml in melodic-software\/standards/u,
    );
    assert.match(unlisted.stderr, /%0ANot a fix: turning this check off/u);

    const listed = spawnScript(
      fixture({ mutateStandards: enroll(REPOSITORY.toLowerCase()) }),
      "run.sh",
      { REPOSITORY },
    );
    assert.equal(listed.status, 0, listed.stdout + listed.stderr);
    assert.match(listed.stdout, /No managed-file hand-edits/u);
  }
});

test("an enrolled repository is checked whatever the letter case of its name", () => {
  const REPOSITORY = "Melodic-Software/Target";
  const handEdit = spawnScript(fixture(), "run.sh", { REPOSITORY });
  assert.equal(handEdit.status, 1, handEdit.stdout + handEdit.stderr);
  assert.match(handEdit.stderr, /- managed\/config\.txt/u);

  const sync = verify(fixture(), { REPOSITORY });
  assert.equal(sync.status, 0, sync.stdout + sync.stderr);
});

test("the standards repository passes as the source of the managed files", () => {
  const result = spawnScript(fixture(), "run.sh", { REPOSITORY: "melodic-software/standards" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /is the source of the managed files/u);
});

test("a repository of another owner is a no-op, also when it is called standards", () => {
  for (const REPOSITORY of [
    "someone-else/standards",
    "someone-else/target",
    "melodic-software-fork/standards",
  ]) {
    const result = spawnScript(fixture(), "run.sh", { REPOSITORY });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(
      result.stdout,
      `Repository ${REPOSITORY} is not a sync-manifest target — no-op.\n`,
    );
  }
});

async function runDependabot(commits, listError) {
  const core = {
    warnings: [],
    info() {},
    warning(message) {
      this.warnings.push(message);
    },
  };
  const selected = await dependabotMode({
    github: fakeGithub({ commits, listError }),
    core,
    owner: "melodic-software",
    repo: "example",
    pullNumber: 7,
    headSha: HEAD_SHA,
  });
  return { selected, warnings: core.warnings.join("\n") };
}

test("a Dependabot PR whose every commit is Dependabot's, verified, is skipped", async () => {
  const earlier = "1111111111111111111111111111111111111111";
  const { selected, warnings } = await runDependabot([
    dependabotCommit(earlier),
    dependabotCommit(HEAD_SHA),
  ]);
  assert.equal(selected, "skip");
  assert.equal(warnings, "");
});

test("a Dependabot PR with one foreign commit fails the hand-edit check on a managed edit", async () => {
  const foreign = "2222222222222222222222222222222222222222";
  const { selected, warnings } = await runDependabot([
    dependabotCommit(foreign, { author: 12345 }),
    dependabotCommit(HEAD_SHA),
  ]);
  assert.equal(selected, "hand-edit");
  assert.ok(warnings.includes(`commit ${foreign}: author id 12345`), warnings);
  const result = spawnScript(fixture(), "run.sh");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /managed\/config\.txt/u);
});

test("an unverified Dependabot commit is not skipped", async () => {
  const { selected, warnings } = await runDependabot([
    dependabotCommit(HEAD_SHA, { verified: false, reason: "unsigned" }),
  ]);
  assert.equal(selected, "hand-edit");
  assert.ok(warnings.includes("verified=false, reason unsigned"), warnings);
});

test("a Dependabot commit not committed by web-flow is not skipped", async () => {
  const { selected } = await runDependabot([dependabotCommit(HEAD_SHA, { committer: 12345 })]);
  assert.equal(selected, "hand-edit");
});

test("a Dependabot PR whose listed head is not the checked head is not skipped", async () => {
  const moved = "3333333333333333333333333333333333333333";
  const { selected, warnings } = await runDependabot([dependabotCommit(moved)]);
  assert.equal(selected, "hand-edit");
  assert.ok(warnings.includes(`last listed commit ${moved}`), warnings);
});

test("an empty or unreadable Dependabot commit list is not skipped", async () => {
  assert.equal((await runDependabot([])).selected, "hand-edit");
  assert.equal(
    (await runDependabot([], new Error("Resource not accessible"))).selected,
    "hand-edit",
  );
});
