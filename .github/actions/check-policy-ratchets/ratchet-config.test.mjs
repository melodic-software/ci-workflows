import assert from "node:assert/strict";
import { test } from "node:test";

import { qualifyBaseRef } from "./ratchet-config.mjs";
import { runPolicyRatchets } from "./run.mjs";
import { ratchetConfig, withRepo, workflowWithInputs } from "./test-repo.mjs";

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

test("an explicit config-path is normalized before it is looked up at the base", () => {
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
        configPath: "./custom/automation.json",
      });
      assert.equal(result.ok, false);
      assert.equal(
        result.configSource,
        "refs/remotes/origin/main:custom/automation.json",
      );
      assert.throws(
        () =>
          runPolicyRatchets({
            rootDir: dir,
            baseRef: "main",
            configPath: "../outside.json",
          }),
        /config-path \.\.\/outside\.json/u,
      );
    },
  );
});

test("an explicit config-path missing at the base falls back to the base probe order", () => {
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
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
      assert.equal(
        result.configSource,
        "refs/remotes/origin/main:automation.json",
      );
    },
  );
});

test("the step summary is built once from the merged findings", () => {
  withRepo(
    {
      "automation.json": ratchetConfig({ maxParams: 3 }),
      "src/a.mjs": "export function a(x) { return x; }\n",
    },
    {
      "automation.json": ratchetConfig({ maxParams: 2 }),
      "src/a.mjs": "export function a(p, q, r, s) { return p + q + r + s; }\n",
      "src/b.mjs": "export function b(x, y, z) { return x + y + z; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({ rootDir: dir, baseRef: "main" });
      assert.deepEqual(
        result.blockingFindings.map((f) => f.file),
        ["src/a.mjs", "src/b.mjs"],
      );
      assert.equal(
        result.summaryMarkdown.match(/blocking ratchet violation/gu)?.length,
        1,
      );
      assert.match(result.summaryMarkdown, /2 blocking ratchet violation/u);
    },
  );
});

test("qualifyBaseRef maps a branch name to its fetched remote-tracking ref verbatim", () => {
  assert.equal(qualifyBaseRef("main"), "refs/remotes/origin/main");
  assert.equal(qualifyBaseRef("origin/x"), "refs/remotes/origin/origin/x");
  assert.equal(qualifyBaseRef(""), "");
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
