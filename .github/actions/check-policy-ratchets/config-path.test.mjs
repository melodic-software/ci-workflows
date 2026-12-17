import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolvePolicyConfigPath } from "./ratchet-config.mjs";
import { runPolicyRatchets } from "./run.mjs";
import { ratchetConfig, withRepo } from "./test-repo.mjs";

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

test("a config-path outside the repository fails a run with no base ref", () => {
  withRepo(
    {},
    { "automation.json": ratchetConfig({ maxParams: 9 }) },
    (dir) => {
      assert.throws(
        () =>
          runPolicyRatchets({
            rootDir: dir,
            baseRef: "",
            configPath: "../outside.json",
          }),
        /config-path \.\.\/outside\.json must be a repository-relative path to a file/u,
      );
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
