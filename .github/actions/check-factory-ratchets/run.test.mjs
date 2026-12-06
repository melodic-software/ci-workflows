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

test("check-factory-ratchets blocks new inline script blocks, deep traversals, cant-fail tests, and low diff-scoped mutation kill rates", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-ratchets-quality-"));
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
            maxInlineScriptLines: 4,
            noDeepParentTraversal: "error",
            cantFailTests: "error",
            mutationMinKillRatePct: 70,
          },
        },
      }),
    );
    writeFileSync(
      path.join(dir, ".github", "workflows", "ci.yml"),
      "jobs:\n  a:\n    steps:\n      - uses: actions/github-script@deadbeef\n        with:\n          script: |\n            const a = 1;\n            const b = 2;\n",
    );
    writeFileSync(
      path.join(dir, "src", "app.mjs"),
      "export function add(a, b) { return a + b; }\n",
    );
    writeFileSync(
      path.join(dir, "src", "app.test.mjs"),
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("adds", () => {\n  assert.equal(1 + 1, 2);\n});\n',
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    writeFileSync(
      path.join(dir, ".github", "workflows", "ci.yml"),
      [
        "jobs:",
        "  a:",
        "    steps:",
        "      - uses: actions/github-script@deadbeef",
        "        with:",
        "          script: |",
        "            const a = 1;",
        "            const b = 2;",
        "            const c = 3;",
        "            const d = 4;",
        "            const e = 5;",
      ].join("\n"),
    );
    const scriptFail = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(scriptFail.ok, false);
    assert.equal(
      scriptFail.blockingFindings[0]?.rule,
      "max-inline-script-lines",
    );

    git(dir, ["checkout", "--", ".github/workflows/ci.yml"]);
    const deepTraversal = "../".repeat(3);
    writeFileSync(
      path.join(dir, "src", "app.mjs"),
      `import { x } from "${deepTraversal}other.mjs";\nexport const y = x;\n`,
    );
    const traversalFail = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(traversalFail.ok, false);
    assert.equal(
      traversalFail.blockingFindings[0]?.rule,
      "no-deep-parent-traversal",
    );

    git(dir, ["checkout", "--", "src/app.mjs"]);
    writeFileSync(
      path.join(dir, "src", "app.test.mjs"),
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("tautology", () => {\n  assert.equal(val, val);\n});\n',
    );
    const cantFail = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(cantFail.ok, false);
    assert.equal(cantFail.blockingFindings[0]?.rule, "cant-fail-test");

    git(dir, ["checkout", "--", "src/app.test.mjs"]);
    writeFileSync(
      path.join(dir, "src", "app.mjs"),
      "export function add(a, b) { return a + b + 0; }\n",
    );
    const mutationReportPath = path.join(dir, "mutation-report.json");
    writeFileSync(
      mutationReportPath,
      JSON.stringify({
        files: [{ path: "src/app.mjs", killed: 5, survived: 5 }],
      }),
    );
    const mutationFail = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
      mutationReportPath,
    });
    assert.equal(mutationFail.ok, false);
    assert.equal(mutationFail.blockingFindings[0]?.rule, "mutation-kill-rate");

    writeFileSync(
      mutationReportPath,
      JSON.stringify({
        files: [{ path: "src/app.mjs", killed: 8, survived: 2 }],
      }),
    );
    const mutationPass = runFactoryRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
      mutationReportPath,
    });
    assert.equal(mutationPass.ok, true);
    assert.equal(mutationPass.mutationSignal.killRatePct, 80);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
