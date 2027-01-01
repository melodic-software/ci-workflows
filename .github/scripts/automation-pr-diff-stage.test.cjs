"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { NO_GIT_CONFIG, commitFiles, git } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const SCRIPT = path.join(__dirname, "automation-pr-diff-stage.sh");
const REAL_GIT = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();

const commits = (cwd, file, count) =>
  Array.from({ length: count }, (_, line) => commitFiles(cwd, { [file]: `${file} ${line}\n` }));

/** A pull request of three commits, and a checkout of depth 1 as actions/checkout leaves it. */
function createPullRequest({ isBaseMoved = false } = {}) {
  const root = makeTemporaryDirectory("diff-stage-");
  const origin = path.join(root, "origin");
  const cwd = path.join(root, "work");
  const bin = path.join(root, "bin");
  for (const directory of [origin, cwd, bin]) fs.mkdirSync(directory);
  git(origin, "init", "--quiet", "--initial-branch=main");
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  const [oldest, , mergeBase] = commits(origin, "base.ts", 3);
  git(origin, "checkout", "--quiet", "-b", "feat/demo");
  const [, reviewed, head] = commits(origin, "change.ts", 3);
  git(origin, "checkout", "--quiet", "main");
  const [, base] = commits(origin, "later.ts", 2);
  const tip = isBaseMoved ? commitFiles(origin, { "newest.ts": "1\n" }) : base;
  git(cwd, "init", "--quiet");
  git(cwd, "remote", "add", "origin", pathToFileURL(origin).href);
  git(cwd, "fetch", "--quiet", "--no-tags", "--depth=1", "origin", tip);
  git(cwd, "checkout", "--quiet", "--detach", "FETCH_HEAD");
  fs.writeFileSync(path.join(root, "pr-meta.json"), JSON.stringify({ baseSha: base }));
  return { root, cwd, bin, oldest, mergeBase, reviewed, head, base, tip };
}

/** Runs the script. `fails` counts the fetches that are refused, `answer` is what GitHub says. */
function stage(pull, { answer = `echo ${pull.mergeBase}`, fails = 0 } = {}) {
  const { root, cwd, bin, head, tip } = pull;
  const log = path.join(root, "calls");
  const output = path.join(root, "output");
  fs.writeFileSync(log, "");
  fs.writeFileSync(output, "");
  const tools = {
    gh: `echo compare >>"$CALLS"\n${answer}`,
    git: `if [[ $1 == fetch && " $* " == *" --depth=1 "* ]]; then
  echo "fetch \${*:7}" >>"$CALLS"
  (($(grep -c fetch "$CALLS") > ${fails})) || exit 128
fi
exec ${REAL_GIT} "$@"`,
  };
  for (const [name, text] of Object.entries(tools)) {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${text}\n`, { mode: 0o755 });
  }
  const { status, stderr } = spawnSync("bash", [SCRIPT], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      ...NO_GIT_CONFIG,
      PATH: `${bin}:${process.env.PATH}`,
      CALLS: log,
      GH_TOKEN: "token",
      GITHUB_SERVER_URL: "https://github.example",
      REPO: "acme/demo",
      HEAD_SHA: head,
      CHECKED_OUT_SHA: tip,
      DEFAULT_BRANCH: "main",
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: output,
    },
  });
  const raw = path.join(root, "pr-raw.tsv");
  return {
    status,
    stderr,
    calls: fs.readFileSync(log, "utf8").trim().split("\n"),
    output: fs.readFileSync(output, "utf8"),
    changed: fs.existsSync(raw) ? fs.readFileSync(raw, "utf8").split("\0").filter(Boolean) : [],
  };
}

const BRANCH = "+refs/heads/main:refs/remotes/origin/main";

/** What a follow-up review needs: the commits since the earlier review, and older base commits. */
async function assertFollowUpSeesNewCommits({ cwd, oldest, mergeBase, reviewed, head, base }) {
  const { ensureCommitAndCheckAncestor } = await import("./review-base-trust.mjs");
  const isAncestor = (older, newer) => ensureCommitAndCheckAncestor(cwd, process.env, older, newer);
  assert.equal(isAncestor(reviewed, head), true);
  assert.deepEqual(git(cwd, "rev-list", `${reviewed}..${head}`).split("\n"), [head]);
  assert.match(git(cwd, "diff", reviewed, head), /-change\.ts 1\n\+change\.ts 2/u);
  assert.equal(isAncestor(mergeBase, head), true);
  assert.equal(git(cwd, "rev-list", "--count", `${mergeBase}..${head}`), "3");
  assert.equal(isAncestor(oldest, base), true);
  assert.equal(isAncestor(head, base), false);
}

function assertStaged({ status, stderr, output, changed }, { mergeBase }, isPrefetched = true) {
  assert.equal(status, 0, stderr);
  assert.equal(output, `merge-base=${mergeBase}\ndefault-branch-prefetched=${isPrefetched}\n`);
  assert.equal(changed.at(-1), "change.ts");
}

for (const [label, answer] of [
  ["at once", ""],
  ["late", "sleep 0.5; "],
]) {
  test(`one fetch gets the head, the default branch and the merge base that GitHub names ${label}`, async () => {
    const pull = createPullRequest();
    const staged = stage(pull, { answer: `${answer}echo ${pull.mergeBase}` });
    assertStaged(staged, pull);
    assert.deepEqual(staged.calls, ["compare", `fetch ${pull.head} ${BRANCH} ${pull.mergeBase}`]);
    await assertFollowUpSeesNewCommits(pull);
  });
}

test("a base commit that the checkout lacks still comes with its history", async () => {
  const pull = createPullRequest({ isBaseMoved: true });
  assertStaged(stage(pull), pull);
  assert.equal(git(pull.cwd, "rev-list", "--count", `${pull.mergeBase}..${pull.base}`), "2");
  await assertFollowUpSeesNewCommits(pull);
});

test("when the joined fetch is refused, the separate fetches give the same result", async () => {
  for (const fails of [1, 2]) {
    const pull = createPullRequest();
    const staged = stage(pull, { fails });
    assertStaged(staged, pull, fails === 1);
    assert.deepEqual(staged.calls, [
      "compare",
      `fetch ${pull.head} ${BRANCH} ${pull.mergeBase}`,
      `fetch ${pull.head} ${BRANCH}`,
      ...(fails === 2 ? [`fetch ${pull.head}`] : []),
      `fetch ${pull.mergeBase}`,
    ]);
    await assertFollowUpSeesNewCommits(pull);
  }
});

test("without a merge base or a head the script stops and stages no diff", () => {
  for (const answer of ["exit 1", "sleep 0.3; exit 1", "echo '{}'", "echo null"]) {
    const pull = createPullRequest();
    const { status, stderr, output, changed, calls } = stage(pull, { answer });
    assert.deepEqual([status, output, changed], [1, "", []], answer);
    assert.match(stderr, /Could not resolve merge base between/u);
    assert.deepEqual(calls, ["compare", `fetch ${pull.head} ${BRANCH}`]);
  }
  const refused = stage(createPullRequest(), { fails: 9 });
  assert.notEqual(refused.status, 0);
  assert.deepEqual([refused.output, refused.changed], ["", []]);
});
