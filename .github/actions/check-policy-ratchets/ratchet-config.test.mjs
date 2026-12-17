import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { runPolicyRatchets } from "./run.mjs";

const EMPTY_GIT_CONFIG = path.join(
  os.tmpdir(),
  `policy-ratchets-config-gitconfig-${String(process.pid)}`,
);

before(() => {
  fs.writeFileSync(EMPTY_GIT_CONFIG, "", "utf8");
});

after(() => {
  fs.rmSync(EMPTY_GIT_CONFIG, { force: true });
});

function git(cwd, args) {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
    stdio: "ignore",
  });
}

function ratchetConfig(ratchets) {
  return JSON.stringify({ schemaVersion: 1, checks: { ratchets } });
}

function workflowWithInputs(count) {
  const inputs = Array.from(
    { length: count },
    (_, idx) => `      in${String(idx)}:\n        type: string\n`,
  ).join("");
  return `on:\n  workflow_call:\n    inputs:\n${inputs}jobs: {}\n`;
}

/**
 * Commit `baseFiles` as `origin/main`, then write `headFiles` to the working tree.
 * @param {Record<string, string>} baseFiles
 * @param {Record<string, string>} headFiles
 */
function withRepo(baseFiles, headFiles, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-ratchets-cfg-"));
  const write = (files) => {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
  };
  try {
    git(dir, ["init", "-b", "main"]);
    write(baseFiles);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "--allow-empty", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    write(headFiles);
    git(dir, ["add", "-A"]);
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a PR that raises maxWorkflowInputs is still measured against the base limit", () => {
  withRepo(
    {
      "automation.json": ratchetConfig({ maxWorkflowInputs: 2 }),
      ".github/workflows/reusable.yml": workflowWithInputs(2),
    },
    {
      "automation.json": ratchetConfig({ maxWorkflowInputs: 5 }),
      ".github/workflows/reusable.yml": workflowWithInputs(3),
    },
    (dir) => {
      const result = runPolicyRatchets({ rootDir: dir, baseRef: "main" });
      assert.equal(result.ok, false);
      assert.deepEqual(
        result.blockingFindings.map((f) => [f.rule, f.file]),
        [["max-workflow-inputs", ".github/workflows/reusable.yml"]],
      );
      assert.equal(
        result.configSource,
        "refs/remotes/origin/main:automation.json",
      );
    },
  );
});

test("a PR that adds a per-file maxWorkflowInputsByFile override is measured against the base limit", () => {
  withRepo(
    {
      "automation.json": ratchetConfig({ maxWorkflowInputs: 2 }),
      ".github/workflows/reusable.yml": workflowWithInputs(2),
    },
    {
      "automation.json": ratchetConfig({
        maxWorkflowInputs: 2,
        maxWorkflowInputsByFile: { ".github/workflows/reusable.yml": 9 },
      }),
      ".github/workflows/reusable.yml": workflowWithInputs(4),
    },
    (dir) => {
      const result = runPolicyRatchets({ rootDir: dir, baseRef: "main" });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-workflow-inputs");
    },
  );
});

test("the config path is probed at the base revision, so a new higher-precedence head file is ignored", () => {
  withRepo(
    {
      ".github/automation.json": ratchetConfig({ maxParams: 2 }),
      "src/a.mjs": "export function a(x, y) { return x + y; }\n",
    },
    {
      "automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": "export function a(x, y, z) { return x + y + z; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({ rootDir: dir, baseRef: "main" });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
      assert.equal(
        result.configSource,
        "refs/remotes/origin/main:.github/automation.json",
      );
    },
  );
});

test("a base with no config file measures the PR against the shipped defaults, not the head config", () => {
  withRepo(
    { "src/a.mjs": "export function a(x) { return x; }\n" },
    {
      "automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs":
        "export function a(p, q, r, s, t, u) { return p + q + r + s + t + u; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({ rootDir: dir, baseRef: "main" });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
      assert.equal(
        result.configSource,
        "refs/remotes/origin/main (no config file; shipped defaults)",
      );
    },
  );
});

test("a PR that tightens a limit is held to its own stricter limit as well", () => {
  withRepo(
    {
      "automation.json": ratchetConfig({ maxParams: 5 }),
      "src/a.mjs": "export function a(x) { return x; }\n",
    },
    {
      "automation.json": ratchetConfig({ maxParams: 3 }),
      "src/a.mjs": "export function a(p, q, r, s) { return p + q + r + s; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({ rootDir: dir, baseRef: "main" });
      assert.equal(result.ok, false);
      assert.deepEqual(
        result.blockingFindings.map((f) => [f.rule, f.file]),
        [["max-params", "src/a.mjs"]],
      );
      assert.equal(
        result.configSource,
        "refs/remotes/origin/main:automation.json",
      );
    },
  );
});

test("advisory findings under a tightened head limit are still reported", () => {
  withRepo(
    {
      "automation.json": ratchetConfig({ maxParams: 5 }),
      "src/a.mjs": "export function a(x) { return x; }\n",
    },
    {
      "automation.json": ratchetConfig({ maxParams: 3 }),
      "src/a.mjs": "export function a(p, q, r, s) { return p + q + r + s; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "main",
        mode: "advisory",
      });
      assert.equal(result.ok, true);
      assert.deepEqual(
        result.advisoryFindings
          .filter((f) => f.rule === "max-params")
          .map((f) => f.file),
        ["src/a.mjs"],
      );
    },
  );
});

test("an explicit config-path is read at the base revision", () => {
  withRepo(
    {
      "custom/automation.json": ratchetConfig({ maxParams: 2 }),
      "src/a.mjs": "export function a(x, y) { return x + y; }\n",
    },
    {
      "custom/automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": "export function a(x, y, z) { return x + y + z; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "main",
        configPath: "custom/automation.json",
      });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
      assert.equal(
        result.configSource,
        "refs/remotes/origin/main:custom/automation.json",
      );
    },
  );
});

test("an explicit config-path missing at the base uses the shipped defaults, not the probed files", () => {
  withRepo(
    {
      "automation.json": ratchetConfig({ maxParams: 2 }),
      "src/a.mjs": "export function a(x, y) { return x + y; }\n",
    },
    {
      "custom/automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": "export function a(x, y, z) { return x + y + z; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "main",
        configPath: "custom/automation.json",
      });
      assert.equal(result.ok, true);
      assert.equal(
        result.configSource,
        "refs/remotes/origin/main (no config file; shipped defaults)",
      );
    },
  );
});

test("only the base ratchet settings are validated, so an unrelated base section cannot block the PR", () => {
  withRepo(
    {
      "automation.json": JSON.stringify({
        schemaVersion: 1,
        retiredSection: true,
        checks: { ratchets: { maxParams: 2 } },
      }),
      "src/a.mjs": "export function a(x, y) { return x + y; }\n",
    },
    {
      "automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": "export function a(x, y, z) { return x + y + z; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({ rootDir: dir, baseRef: "main" });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
    },
  );
});

test("an invalid base config fails closed", () => {
  withRepo(
    { "automation.json": "{ not json" },
    { "automation.json": ratchetConfig({ maxParams: 9 }) },
    (dir) => {
      assert.throws(
        () => runPolicyRatchets({ rootDir: dir, baseRef: "main" }),
        {
          name: "SyntaxError",
        },
      );
    },
  );
});

test("a base ref that does not resolve fails closed instead of falling back to the head config", () => {
  withRepo(
    { "automation.json": ratchetConfig({ maxParams: 2 }) },
    { "automation.json": ratchetConfig({ maxParams: 9 }) },
    (dir) => {
      assert.throws(
        () => runPolicyRatchets({ rootDir: dir, baseRef: "missing-branch" }),
        /refs\/remotes\/origin\/missing-branch/u,
      );
    },
  );
});

test("without a base ref the working-tree config applies and is reported as the source", () => {
  withRepo(
    {},
    {
      "automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs":
        "export function a(p, q, r, s, t, u) { return p + q + r + s + t + u; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "",
        mode: "enforcing",
      });
      assert.equal(result.ok, true);
      assert.equal(result.configSource, "working tree:automation.json");
    },
  );
});
