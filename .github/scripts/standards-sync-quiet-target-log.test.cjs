"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const util = require("node:util");
const test = require("node:test");
const {
  repoRoot,
  syncJob,
  FIXTURE_TOKEN,
  FIXTURE_CONTENT,
  SYNC_BRANCH,
  steps,
  runBlocks,
  unreviewedUses,
  git,
  makeTarget,
  runCheckout,
  assertQuiet,
  withTempDir,
  prepareSync,
  octokitShapedErrorCarryingTargetContent,
} = require("./standards-sync-fixtures.cjs");

test("per-target steps run no action that prints a target's git output", () => {
  assert.ok(syncJob.length > 0, "the sync job must exist");
  const offenders = steps(syncJob).flatMap((step) =>
    unreviewedUses(step).map(
      (uses) => `${step.match(/- name: (.*)/u)[1]}: ${uses}`,
    ),
  );
  assert.deepEqual(offenders, []);
});

test("per-target inline scripts run no git command that prints commits or branches", () => {
  const printing =
    /\bgit\s+(?:-C\s+\S+\s+)?(?:checkout|switch|reset|log|show|status|fetch|pull|clone|cherry-pick|rebase|merge|commit|branch|stash|diff)\b/u;
  const offenders = runBlocks(syncJob).filter((script) =>
    printing.test(script),
  );
  assert.deepEqual(offenders, []);
});

test("Check out target checks out the default branch head and prints none of the target's content", () =>
  withTempDir((root) => {
    const { baseSha } = makeTarget(root);
    fs.mkdirSync(path.join(root, ".target"));
    fs.writeFileSync(
      path.join(root, ".target", "stale.txt"),
      "left by an earlier job\n",
    );
    const result = runCheckout(root);
    assert.equal(result.status, 0, result.log);
    assertQuiet(result.log);
    const target = path.join(root, ".target");
    assert.equal(git(target, "rev-parse", "HEAD"), baseSha);
    assert.equal(git(target, "status", "--porcelain"), "");
    assert.ok(!fs.existsSync(path.join(target, "stale.txt")));
    assert.equal(git(target, "rev-parse", "--is-shallow-repository"), "true");
    const header = Buffer.from(`x-access-token:${FIXTURE_TOKEN}`).toString(
      "base64",
    );
    assert.match(result.log, new RegExp(`^::add-mask::${header}$`, "mu"));
    const config = fs.readFileSync(path.join(target, ".git", "config"), "utf8");
    assert.doesNotMatch(config, /extraheader|AUTHORIZATION/iu);
    assert.ok(!config.includes(header) && !config.includes(FIXTURE_TOKEN));
  }));

test("Check out target fails with a message that names no target content", () =>
  withTempDir((root) => {
    makeTarget(root);
    fs.rmSync(path.join(root, "server"), { recursive: true });
    const result = runCheckout(root);
    assert.notEqual(result.status, 0);
    assert.match(
      result.log,
      /^::error::Could not read the target's default branch/mu,
    );
    assertQuiet(result.log);
  }));

test("Compute the prepared sync tree prints no target path git warns about", () =>
  withTempDir((root) => {
    const prepared = prepareSync(root);
    assert.equal(prepared.status, 0, prepared.log);
    assertQuiet(prepared.log);
    assert.equal(prepared.outputs["base-sha"], prepared.baseSha);
  }));

test("every github-script entry in the per-target job contains a failing API without logging its request", async () => {
  const actions = path.join(repoRoot, ".github", "actions");
  const entries = [
    ["publish-sync-pr/publish-pr.cjs", "publishSyncPr"],
    ["reconcile-sync-branch/reconcile-branch.cjs", "reconcileSyncBranch"],
    ["check-sync-merge-queue/check-queue.cjs", "checkSyncMergeQueue"],
    ["enable-sync-automerge/arm-automerge.cjs", "enableSyncAutomerge"],
    ["merge-sync-pr-on-bypass/direct-merge.cjs", "mergeSyncPrOnBypass"],
  ];
  const throwing = () =>
    new Proxy(async () => {}, {
      get: (_target, key) => (key === "then" ? undefined : throwing()),
      apply: async (_target, _this, args) => {
        throw octokitShapedErrorCarryingTargetContent(args[0] ?? {});
      },
    });
  for (const [file, name] of entries) {
    const logs = [];
    const core = {
      info: (message) => logs.push(message),
      warning: (message) => logs.push(message),
      setFailed: (message) => logs.push(message),
      setOutput: () => {},
      summary: { addRaw: () => ({ write: async () => {} }) },
    };
    const entry = require(path.join(actions, file))[name];
    await entry({
      github: throwing(),
      core,
      sleep: async () => {},
      env: {
        OWNER: "fixture-owner",
        REPO: "fixture-repo",
        BRANCH: SYNC_BRANCH,
        BASE_SHA: "a".repeat(40),
        BASE_TREE: "b".repeat(40),
        PREPARED_TREE: "c".repeat(40),
        PR_NUMBER: "17",
        OPERATION: "created",
        HEAD_SHA: "d".repeat(40),
        HEAD_RETRY_SECONDS: "0",
      },
    }).catch((error) => {
      logs.push(
        `github-script prints a rejected error whole: ${util.inspect(error, { depth: null })}`,
      );
    });
    assert.ok(logs.length > 0, `${name} must report the failure`);
    assertQuiet(logs.join("\n"));
    assert.doesNotMatch(
      logs.join("\n"),
      /rejected error/u,
      `${name} must not reject`,
    );
  }
});

test("Check out target leaves Git LFS pointers unsmudged, as actions/checkout does with lfs: false", () =>
  withTempDir((root) => {
    const pointer =
      "version https://git-lfs.github.com/spec/v1\noid sha256:fixture\nsize 4\n";
    const driver = path.join(root, "lfs-standin-smudge.sh");
    const marker = path.join(root, "lfs-standin-smudge.seen");
    fs.writeFileSync(
      driver,
      [
        "#!/bin/sh",
        `printf 'skip=%s\\n' "$GIT_LFS_SKIP_SMUDGE" >> '${marker}'`,
        'if [ "$GIT_LFS_SKIP_SMUDGE" = 1 ]; then exec cat; fi',
        "cat > /dev/null",
        "echo downloaded",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const globalConfig = path.join(root, "lfs-standin.gitconfig");
    fs.writeFileSync(
      globalConfig,
      `[filter "lfs"]\n\tclean = cat\n\tsmudge = "${driver}"\n\trequired = true\n`,
    );
    const isolated = {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: globalConfig,
    };
    const saved = Object.fromEntries(
      Object.keys(isolated).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, isolated);
    try {
      makeTarget(root, (work) => {
        fs.appendFileSync(
          path.join(work, ".gitattributes"),
          "*.bin filter=lfs\n",
        );
        fs.writeFileSync(path.join(work, "asset.bin"), pointer);
      });
      const result = runCheckout(root);
      assert.equal(result.status, 0, result.log);
      assert.equal(fs.readFileSync(marker, "utf8"), "skip=1\n");
      assert.equal(
        fs.readFileSync(path.join(root, ".target", "asset.bin"), "utf8"),
        pointer,
      );
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }));

function flakyGitOnPath(root, subcommand, failures) {
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const realGit = execFileSync("bash", ["-c", "command -v git"], {
    encoding: "utf8",
  }).trim();
  const attempts = path.join(root, `${subcommand}-attempts`);
  fs.writeFileSync(
    path.join(bin, "git"),
    [
      "#!/usr/bin/env bash",
      `if [[ "$1" == -C && "$3" == ${subcommand} ]]; then`,
      `  echo attempt >> ${JSON.stringify(attempts)}`,
      `  if (( $(wc -l < ${JSON.stringify(attempts)}) <= ${failures} )); then`,
      `    echo "fatal: ${FIXTURE_CONTENT}" >&2`,
      `    echo "${FIXTURE_CONTENT}"`,
      "    exit 128",
      "  fi",
      "fi",
      `exec ${JSON.stringify(realGit)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const count = () =>
    fs.existsSync(attempts)
      ? fs.readFileSync(attempts, "utf8").trim().split("\n").length
      : 0;
  return { env: { PATH: `${bin}:${process.env.PATH}` }, count };
}

for (const [subcommand, step] of [
  ["ls-remote", "Reading the default branch"],
  ["fetch", "Fetching the default branch"],
]) {
  test(`Check out target retries a ${subcommand} that fails once and logs none of its output`, () =>
    withTempDir((root) => {
      const { baseSha } = makeTarget(root);
      const flaky = flakyGitOnPath(root, subcommand, 1);
      const result = runCheckout(root, flaky.env);
      assert.equal(result.status, 0, result.log);
      assertQuiet(result.log);
      assert.equal(flaky.count(), 2);
      assert.match(
        result.log,
        new RegExp(`^${step} failed on attempt 1 of 3; retrying\\.$`, "mu"),
      );
      assert.equal(
        git(path.join(root, ".target"), "rev-parse", "HEAD"),
        baseSha,
      );
    }));
}

for (const [subcommand, message] of [
  ["ls-remote", "Could not read the target's default branch"],
  ["fetch", "Could not fetch the target's default branch"],
]) {
  test(`Check out target stops after 3 failed ${subcommand} attempts with a neutral message`, () =>
    withTempDir((root) => {
      makeTarget(root);
      const flaky = flakyGitOnPath(root, subcommand, 3);
      const result = runCheckout(root, flaky.env);
      assert.equal(result.status, 1, result.log);
      assertQuiet(result.log);
      assert.equal(flaky.count(), 3);
      assert.match(
        result.log,
        new RegExp(
          `^::error::${message}; git's output stays out of this public log\\.$`,
          "mu",
        ),
      );
    }));
}
