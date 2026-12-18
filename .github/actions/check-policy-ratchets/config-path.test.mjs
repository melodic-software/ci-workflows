import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  normalizeConfigPath,
  resolvePolicyConfigPath,
} from "./ratchet-config.mjs";
import { runPolicyRatchets } from "./run.mjs";
import { git, ratchetConfig, withRepo } from "./test-repo.mjs";

const REJECTED = ["/abs.json", "..\\x.json", "a/../../x.json", ".", "custom/"];

function withEmptyDir(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-config-path-"));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const input of REJECTED) {
  test(`config-path ${JSON.stringify(input)} is rejected as not a repository-relative file path`, () => {
    withEmptyDir((dir) => {
      assert.throws(
        () => resolvePolicyConfigPath(dir, input),
        /must be a repository-relative path to a file/u,
      );
    });
  });
}

test("a backslash config-path is normalized to the repository-relative form", () => {
  withEmptyDir((dir) => {
    fs.mkdirSync(path.join(dir, "custom"));
    fs.writeFileSync(path.join(dir, "custom", "automation.json"), "{}");
    assert.equal(
      resolvePolicyConfigPath(dir, ".\\custom\\automation.json"),
      "custom/automation.json",
    );
  });
});

for (const baseRef of ["", "main"]) {
  test(`a config-path outside the repository fails a run with base ref ${JSON.stringify(baseRef)}`, () => {
    withRepo(
      { "automation.json": ratchetConfig({ maxParams: 9 }) },
      { "automation.json": ratchetConfig({ maxParams: 9 }) },
      (dir) => {
        assert.throws(
          () =>
            runPolicyRatchets({
              rootDir: dir,
              baseRef,
              configPath: "../outside.json",
            }),
          /config-path \.\.\/outside\.json must be a repository-relative path to a file/u,
        );
      },
    );
  });
}

for (const [input, expected] of [
  ["./a.json", "a.json"],
  ["a//b.json", "a/b.json"],
  ["custom/./x.json", "custom/x.json"],
  [".\\custom\\automation.json", "custom/automation.json"],
  ["  automation.json  ", "automation.json"],
  ["", ""],
]) {
  test(`normalizeConfigPath(${JSON.stringify(input)}) is ${JSON.stringify(expected)}`, () => {
    assert.equal(normalizeConfigPath(input), expected);
  });
}

const SIX_PARAMS =
  "export function a(p, q, r, s, t, u) { return p + q + r + s + t + u; }\n";

const EXPLICIT_PATH = "ci/automation.json";

test("a probed file that replaces an absent explicit config-path keeps the shipped defaults as a floor (no base ref)", () => {
  withRepo(
    {},
    {
      ".github/automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": SIX_PARAMS,
    },
    (dir) => {
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "",
        mode: "enforcing",
        configPath: EXPLICIT_PATH,
      });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
    },
  );
});

test("a probed file that replaces an absent explicit config-path keeps the shipped defaults as a floor (with base ref)", () => {
  withRepo(
    {
      ".github/automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": "export function a(x) { return x; }\n",
    },
    {
      ".github/automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": SIX_PARAMS,
    },
    (dir) => {
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "main",
        configPath: EXPLICIT_PATH,
      });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
    },
  );
});

test("only the head substituting a probed file still keeps the shipped defaults floor", () => {
  withRepo(
    {
      [EXPLICIT_PATH]: ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": "export function a(x) { return x; }\n",
    },
    {
      ".github/automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": SIX_PARAMS,
    },
    (dir) => {
      fs.rmSync(path.join(dir, EXPLICIT_PATH));
      git(dir, ["add", "-A"]);
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "main",
        configPath: EXPLICIT_PATH,
      });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
    },
  );
});

test("only the base substituting a probed file still keeps the shipped defaults floor", () => {
  withRepo(
    {
      ".github/automation.json": ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": "export function a(x) { return x; }\n",
    },
    {
      [EXPLICIT_PATH]: ratchetConfig({ maxParams: 9 }),
      "src/a.mjs": SIX_PARAMS,
    },
    (dir) => {
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "main",
        configPath: EXPLICIT_PATH,
      });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
    },
  );
});

test("an explicit config-path absent in the working tree falls back to the probe order", () => {
  withRepo(
    {},
    {
      ".github/automation.json": ratchetConfig({ maxParams: 2 }),
      "src/a.mjs": "export function a(x, y, z) { return x + y + z; }\n",
    },
    (dir) => {
      const result = runPolicyRatchets({
        rootDir: dir,
        baseRef: "",
        mode: "enforcing",
        configPath: "automation.json",
      });
      assert.equal(result.ok, false);
      assert.equal(result.blockingFindings[0]?.rule, "max-params");
      assert.equal(result.configSource, "working tree:.github/automation.json");
    },
  );
});
