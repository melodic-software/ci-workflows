import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { skipScan } from "#scripts/agent-stage-export-fixture.mjs";
import gitFixtures from "#scripts/git-fixtures.cjs";
import temporaryDirectories from "#scripts/temporary-directories.cjs";

import { runPreSandboxSetup } from "./run.mjs";

const { commitFiles, git, NO_GIT_CONFIG } = gitFixtures;
const { makeTemporaryDirectory } = temporaryDirectories;

const DISPATCH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../run-automation-script/dispatch-bash.sh",
);
const SETUP_SCRIPT = "source scripts/helper.sh\n";
const HELPER = "mkdir -p public-games\necho trusted >public-games/data.json\n";
const TRUSTED_FILES = {
  ".gitignore": "public-games/\n",
  "app.txt": "base\n",
  "scripts/setup.sh": SETUP_SCRIPT,
  "scripts/helper.sh": HELPER,
};

const read = (directory, name) => fs.readFileSync(path.join(directory, name), "utf8");

function makeOrigin(files) {
  const origin = makeTemporaryDirectory("setup-origin-");
  git(origin, "init", "--quiet", "--initial-branch=main");
  return { origin, base: commitFiles(origin, files) };
}

function commitOnBranch(origin, branch, start, files) {
  git(origin, "checkout", "--quiet", "-B", branch, start);
  return commitFiles(origin, files);
}

// The git commands of actions/checkout, without the hook settings of the fixtures:
// https://github.com/actions/checkout/blob/v7/src/git-source-provider.ts
function checkOut(workspace, origin, ref, { clean }) {
  const run = (...args) =>
    execFileSync("git", args, {
      cwd: workspace,
      stdio: "pipe",
      env: { ...process.env, ...NO_GIT_CONFIG },
    });
  if (!fs.existsSync(path.join(workspace, ".git"))) {
    run("init", "--quiet");
    run("remote", "add", "origin", origin);
  } else if (clean) {
    run("clean", "-ffdx");
    run("reset", "--hard", "HEAD");
  }
  run("fetch", "--quiet", "--no-tags", "--depth=1", "origin", ref);
  run("checkout", "--quiet", "--force", ref);
}

async function startLeg({ origin, trustedRef, checkoutRef, script = SETUP_SCRIPT }) {
  const root = makeTemporaryDirectory("setup-leg-");
  const workspace = path.join(root, "workspace");
  const temp = path.join(root, "temp");
  fs.mkdirSync(workspace);
  fs.mkdirSync(temp);
  checkOut(workspace, origin, trustedRef, { clean: true });
  await runPreSandboxSetup({
    cwd: workspace,
    command: "bash scripts/setup.sh",
    expectedSha256: hash("sha256", script),
    trustedRef,
    stage: "work-implementation",
    setupDir: path.join(temp, "agent-setup"),
  });
  checkOut(workspace, origin, checkoutRef, { clean: false });
  const runScript = (name, env = {}) =>
    execFileSync("bash", [DISPATCH], {
      cwd: workspace,
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: temp, AUTOMATION_SCRIPT: name, ...env },
    });
  const output = path.join(temp, "cleanup-output");
  fs.writeFileSync(output, "");
  const removalLog = runScript("agent-stage-remove-unignored-setup-outputs.sh", {
    GITHUB_OUTPUT: output,
  });
  const setupOutputs = /^setup-outputs=(.+)$/mu.exec(fs.readFileSync(output, "utf8"))?.[1] ?? "";
  assert.equal(git(workspace, "rev-parse", "HEAD"), checkoutRef);
  assert.equal(git(workspace, "status", "--porcelain"), "");
  return { workspace, temp, runScript, removalLog, setupOutputs };
}

function exportPatch({ temp, runScript, setupOutputs }, baseSha) {
  const output = path.join(temp, "github-output");
  runScript("agent-stage-export-patch.sh", {
    ...skipScan(),
    GITHUB_OUTPUT: output,
    STAGE: "work-implementation",
    LEG_ID: "p01-primary",
    GITHUB_RUN_ATTEMPT: "1",
    BASE_SHA: baseSha,
    SETUP_OUTPUTS: setupOutputs,
    STAGE_OUTCOME: "failure",
  });
  return /^artifact-path=(.+)$/mu.exec(fs.readFileSync(output, "utf8"))[1];
}

test("a resumed WIP commit cannot change what setup loads, or run its own code when it is checked out", async () => {
  const sentinel = path.join(makeTemporaryDirectory("setup-sentinel-"), "ran");
  const script = `${SETUP_SCRIPT}git config core.hooksPath .husky\n`;
  const { origin, base } = makeOrigin({ ...TRUSTED_FILES, "scripts/setup.sh": script });
  const wip = commitOnBranch(origin, "wip", base, {
    "scripts/helper.sh": `touch ${sentinel}\n`,
    ".husky/post-checkout": (file) =>
      fs.writeFileSync(file, `#!/bin/sh\ntouch ${sentinel}\n`, { mode: 0o755 }),
  });

  const leg = await startLeg({ origin, trustedRef: base, checkoutRef: wip, script });

  assert.equal(read(leg.workspace, "public-games/data.json"), "trusted\n");
  assert.equal(fs.existsSync(sentinel), false, "no WIP code runs outside the sandbox");
});

test("a checkpoint that is older than a change to the setup script resumes with the outputs of the new script", async () => {
  const { origin, base } = makeOrigin(TRUSTED_FILES);
  const wip = commitOnBranch(origin, "wip", base, { "app.txt": "checkpoint\n" });
  const script = `${SETUP_SCRIPT}echo new >public-games/version\n`;
  const trustedRef = commitOnBranch(origin, "main", base, { "scripts/setup.sh": script });

  const leg = await startLeg({ origin, trustedRef, checkoutRef: wip, script });

  assert.equal(read(leg.workspace, "app.txt"), "checkpoint\n");
  assert.equal(read(leg.workspace, "scripts/setup.sh"), SETUP_SCRIPT);
  assert.equal(read(leg.workspace, "public-games/version"), "new\n");
  assert.equal(leg.removalLog, "");
});

test("a checkpoint that is older than setup itself resumes without the outputs it does not ignore, and says so", async () => {
  const { origin, base } = makeOrigin({ "app.txt": "base\n" });
  const wip = commitOnBranch(origin, "wip", base, { "app.txt": "checkpoint\n" });
  const trustedRef = commitOnBranch(origin, "main", base, TRUSTED_FILES);

  const leg = await startLeg({ origin, trustedRef, checkoutRef: wip });

  assert.equal(fs.existsSync(path.join(leg.workspace, "public-games")), false);
  assert.match(leg.removalLog, /^::warning::Removed setup outputs .*\n.*public-games\/\n$/u);
});

test("the fallback leg applies the primary leg's patch over its own setup outputs", async () => {
  const { origin, base } = makeOrigin(TRUSTED_FILES);
  const refs = { origin, trustedRef: base, checkoutRef: base };
  const primary = await startLeg(refs);
  fs.writeFileSync(path.join(primary.workspace, "app.txt"), "primary work\n");
  fs.writeFileSync(path.join(primary.workspace, "added.txt"), "added\n");
  fs.writeFileSync(path.join(primary.workspace, ".gitignore"), "other/\n");
  const patch = exportPatch(primary, base);
  assert.doesNotMatch(fs.readFileSync(patch, "utf8"), /public-games\/data\.json/u);

  const fallback = await startLeg(refs);
  const log = fallback.runScript("agent-stage-apply-prior-patch.sh", {
    PATCH_DIR: path.dirname(patch),
    PATCH_NAME: path.basename(patch),
    FALLBACK_REASON: "limit-stop",
  });

  assert.doesNotMatch(log, /::warning::/u);
  assert.equal(read(fallback.workspace, "app.txt"), "primary work\n");
  assert.equal(read(fallback.workspace, "added.txt"), "added\n");
  assert.equal(read(fallback.workspace, ".gitignore"), "other/\n");
  assert.equal(read(fallback.workspace, "public-games/data.json"), "trusted\n");
});
