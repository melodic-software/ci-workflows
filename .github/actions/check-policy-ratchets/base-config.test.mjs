import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { runPolicyRatchets } from "./run.mjs";
import { git, ratchetConfig, withRepo } from "./test-repo.mjs";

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

const SIX_PARAMS =
  "export function a(p, q, r, s, t, u) { return p + q + r + s + t + u; }\n";

for (const [label, baseText] of [
  ["invalid JSON", "{ not json"],
  ["invalid ratchet settings", ratchetConfig({ maxParams: "not-a-number" })],
]) {
  test(`base ${label} falls back to the shipped defaults plus head settings, with a warning`, () => {
    withRepo(
      {
        "automation.json": baseText,
        "src/a.mjs": "export function a(x) { return x; }\n",
      },
      {
        "automation.json": ratchetConfig({ maxParams: 9 }),
        "src/a.mjs": SIX_PARAMS,
      },
      (dir) => {
        const result = runPolicyRatchets({ rootDir: dir, baseRef: "main" });
        assert.equal(result.ok, false);
        assert.equal(result.blockingFindings[0]?.rule, "max-params");
        assert.equal(
          result.configSource,
          "refs/remotes/origin/main:automation.json (invalid; shipped defaults)",
        );
        assert.match(
          result.configWarning ?? "",
          /refs\/remotes\/origin\/main:automation\.json/u,
        );
      },
    );
  });
}

test("a base config that is a symlink fails closed, naming the path and mode", () => {
  withRepo(
    {
      "real.json": ratchetConfig({ maxParams: 2 }),
      "automation.json": { symlink: "real.json" },
    },
    { "automation.json": ratchetConfig({ maxParams: 9 }) },
    (dir) => {
      assert.throws(
        () => runPolicyRatchets({ rootDir: dir, baseRef: "main" }),
        /automation\.json.*120000/u,
      );
    },
  );
});

test("a base config blob that cannot be read fails closed instead of using the defaults", () => {
  withRepo(
    { "automation.json": ratchetConfig({ maxParams: 2 }) },
    { "automation.json": ratchetConfig({ maxParams: 9 }) },
    (dir) => {
      const blob = git(dir, ["rev-parse", "HEAD:automation.json"]).trim();
      fs.rmSync(
        path.join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
      );
      assert.throws(
        () => runPolicyRatchets({ rootDir: dir, baseRef: "main" }),
        /policy-ratchets: cannot read refs\/remotes\/origin\/main:automation\.json/u,
      );
    },
  );
});
