import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { STANDARDS_ROOT } from "#scripts/standards-checkout-fixture.cjs";

import { listUnexplainedSwitches } from "./unexplained-switches.ts";

const REASON = "outside-limit: another step runs it: https://example.invalid/e";
const EXPLAINED = { enabled: false, reason: REASON };
const SWITCH_WARNING = /^::warning::[^\n]*switch a check off/mu;

test("lists each check that is off without a reason, and nothing else", () => {
  assert.deepEqual(
    listUnexplainedSwitches({
      checks: {
        runChecks: {
          typos: false,
          gitleaks: true,
          shfmt: EXPLAINED,
          biomeIncludePlugins: false,
          biomeMode: "auto",
        },
        staticAnalysis: {
          tools: { knip: { enabled: false, mode: "auto" }, ty: EXPLAINED, ruff: { mode: "auto" } },
        },
      },
    }),
    ["checks.runChecks.typos", "checks.staticAnalysis.tools.knip"],
  );
  for (const document of [undefined, {}, { checks: { runChecks: [] } }]) {
    assert.deepEqual(listUnexplainedSwitches(document), []);
  }
});

function runResolver(checks: object) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unexplained-"));
  try {
    fs.writeFileSync(
      path.join(root, "automation.json"),
      JSON.stringify({ schemaVersion: 1, checks }),
    );
    return spawnSync(process.execPath, [path.join(import.meta.dirname, "resolve.ts")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, GITHUB_WORKSPACE: root, STANDARDS_DIR: STANDARDS_ROOT },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the resolver warns by name and still passes", () => {
  const { status, stderr, stdout } = runResolver({ runChecks: { typos: false } });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /^typos=false$/mu);
  assert.match(
    stderr,
    /^::warning::[^\n]*checks\.runChecks\.typos\b[^\n]*Fix: [^\n]*Not a fix: /mu,
  );
  assert.match(stderr, SWITCH_WARNING);
  const explained = runResolver({ runChecks: { typos: EXPLAINED } });
  assert.equal(explained.status, 0, explained.stderr);
  assert.doesNotMatch(explained.stderr, SWITCH_WARNING);
});
