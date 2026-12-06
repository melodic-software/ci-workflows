import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { runFactoryRatchets } from "./run.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  execFileSync("git", args, { cwd, env: GIT_ENV, stdio: "ignore" });
}

test("check-factory-ratchets enforces BiDi, context budgets, and shrinking ratchets against PR base", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-ratchets-"));
  try {
    git(dir, ["init", "-b", "main"]);
    mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: {
          ratchets: {
            maxInlineRunLines: 4,
            maxParams: 3,
            bidiUnicode: "error",
            contextBudgetsKb: { "AGENTS.md": 1, prompts: 1, spokes: 1 },
          },
        },
      }),
    );
    writeFileSync(path.join(dir, "AGENTS.md"), "# Short guide\n");
    writeFileSync(
      path.join(dir, ".github", "workflows", "legacy.yml"),
      "jobs:\n  a:\n    steps:\n      - run: |\n          echo 1\n          echo 2\n          echo 3\n          echo 4\n          echo 5\n",
    );
    writeFileSync(
      path.join(dir, "src", "clean.mjs"),
      "export function ok(a, b) { return a + b; }\n",
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    const unchanged = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.advisoryFindings.length, 1);

    writeFileSync(
      path.join(dir, "src", "bad.mjs"),
      "export function tooMany(a, b, c, d) { return a + b + c + d; }\n",
    );
    git(dir, ["add", "src/bad.mjs"]);
    const regressed = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(regressed.ok, false);
    assert.equal(regressed.blockingFindings[0]?.rule, "max-params");

    writeFileSync(
      path.join(dir, "src", "bad.mjs"),
      "export const s = '\u202E';\n",
    );
    const bidi = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(bidi.ok, false);
    assert.equal(bidi.blockingFindings[0]?.rule, "bidi-unicode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("check-factory-ratchets ratchets pre-existing oversized AGENTS.md against baseRef in auto mode", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-ratchets-budget-"));
  try {
    git(dir, ["init", "-b", "main"]);
    mkdirSync(path.join(dir, "tools"), { recursive: true });
    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { ratchets: { contextBudgetsKb: { "AGENTS.md": 1 } } },
      }),
    );
    writeFileSync(path.join(dir, "AGENTS.md"), "a".repeat(1500));
    writeFileSync(path.join(dir, "tools", "AGENTS.md"), "b".repeat(1400));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    writeFileSync(path.join(dir, "AGENTS.md"), "a".repeat(1450));
    const shrunk = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(shrunk.ok, true);
    assert.equal(shrunk.advisoryFindings.length, 2);

    const enforcing = runFactoryRatchets({
      rootDir: dir,
      mode: "enforcing",
      baseRef: "main",
    });
    assert.equal(enforcing.ok, false);
    assert.equal(enforcing.blockingFindings.length, 2);

    writeFileSync(path.join(dir, "AGENTS.md"), "a".repeat(1600));
    const grown = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(grown.ok, false);
    assert.equal(grown.blockingFindings.length, 1);
    assert.equal(grown.blockingFindings[0]?.file, "AGENTS.md");

    writeFileSync(path.join(dir, "AGENTS.md"), "a".repeat(1500));
    mkdirSync(path.join(dir, "docs"), { recursive: true });
    writeFileSync(path.join(dir, "docs", "AGENTS.md"), "c".repeat(1200));
    git(dir, ["add", "docs/AGENTS.md"]);
    const newOversized = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(newOversized.ok, false);
    assert.equal(newOversized.blockingFindings.length, 1);
    assert.equal(newOversized.blockingFindings[0]?.file, "docs/AGENTS.md");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
