import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolvePolicyConfigPath } from "./ratchet-config.mjs";
import { git, runPolicyRatchets, withRepo } from "./test-repo.mjs";

test("resolvePolicyConfigPath probes automation.json and .github/automation.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-probe-"));
  try {
    assert.equal(resolvePolicyConfigPath(dir, ""), "automation.json");

    fs.mkdirSync(path.join(dir, ".github"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".github", "automation.json"),
      "{}",
      "utf8",
    );
    assert.equal(resolvePolicyConfigPath(dir, ""), ".github/automation.json");

    fs.writeFileSync(path.join(dir, "automation.json"), "{}", "utf8");
    assert.equal(resolvePolicyConfigPath(dir, ""), "automation.json");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-policy-ratchets enforces monotonic ratchets, all-10 BiDi/NUL rules, binary exclusion, and advisory mutant reporting", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-ratchets-"));
  try {
    git(dir, ["init", "-b", "main"]);
    fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, ".github", "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: {
          ratchets: {
            mode: "auto",
            maxInlineRunLines: 4,
            maxParams: 3,
            bidiUnicode: "error",
            contextBudgetsKb: { "AGENTS.md": 1, prompts: 1, spokes: 1 },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Short guide\n");
    fs.writeFileSync(
      path.join(dir, ".github", "workflows", "legacy.yml"),
      "jobs:\n  a:\n    steps:\n      - run: |\n          echo 1\n          echo 2\n          echo 3\n          echo 4\n          echo 5\n",
    );
    fs.writeFileSync(
      path.join(dir, "src", "clean.mjs"),
      "export function ok(a, b) { return a + b; }\n",
    );
    fs.writeFileSync(
      path.join(dir, "assets", "logo.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    const mutationFile = path.join(dir, "mutation-report.json");
    fs.writeFileSync(
      mutationFile,
      JSON.stringify({
        files: [{ path: "src/clean.mjs", killed: 0, survived: 2 }],
      }),
    );

    const unchanged = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
      mutationReportPath: mutationFile,
    });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.blockingFindings.length, 0);
    assert.ok(
      unchanged.advisoryFindings.some((f) => f.rule === "max-inline-run-lines"),
    );

    fs.writeFileSync(
      path.join(dir, "src", "bad.mjs"),
      "export function tooMany(a, b, c, d) { return a + b + c + d; }\n",
    );
    git(dir, ["add", "src/bad.mjs"]);
    const regressed = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(regressed.ok, false);
    assert.equal(regressed.blockingFindings[0]?.rule, "max-params");

    fs.writeFileSync(
      path.join(dir, "src", "bad.mjs"),
      Buffer.from("export const z = '\u0000\u202E';\n", "utf8"),
    );
    const bidiNul = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(bidiNul.ok, false);
    assert.equal(
      bidiNul.blockingFindings.filter((f) => f.rule === "bidi-unicode").length,
      2,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-policy-ratchets preserves C# and Bats base snapshots in auto mode", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-ratchets-cs-"));
  try {
    git(dir, ["init", "-b", "main"]);
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { ratchets: { mode: "auto", cantFailTests: "error" } },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "tests", "LegacyTests.cs"),
      [
        "public class LegacyTests {",
        "  [Fact]",
        "  public void HelperOnly() {",
        "    Verify();",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(dir, "tests", "legacy.bats"),
      ['@test "existing" {', "  run true", "}", ""].join("\n"),
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    const unchanged = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.blockingFindings.length, 0);
    assert.equal(
      unchanged.advisoryFindings.filter((f) => f.rule === "cant-fail-test")
        .length,
      2,
    );

    fs.writeFileSync(
      path.join(dir, "tests", "LegacyTests.cs"),
      [
        "public class LegacyTests {",
        "  [Fact]",
        "  public void HelperOnly() {",
        "    Verify();",
        "  }",
        "  [Fact]",
        "  public void AddedEmpty() {",
        "    var x = 1;",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    const regressed = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(regressed.ok, false);
    assert.equal(regressed.blockingFindings.length, 1);
    assert.equal(regressed.blockingFindings[0]?.file, "tests/LegacyTests.cs");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-policy-ratchets skips bidiUnicodeExclude paths while blocking mutable paths", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "policy-ratchets-bidi-excl-"),
  );
  try {
    git(dir, ["init", "-b", "main"]);
    fs.mkdirSync(path.join(dir, "sources", "video"), { recursive: true });
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: {
          ratchets: {
            bidiUnicode: "error",
            bidiUnicodeExclude: ["sources/**"],
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "sources", "video", "info.json"),
      '{"title":"Captured \uFE0F\u200B"}\n',
    );
    fs.writeFileSync(
      path.join(dir, "scripts", "check.mjs"),
      "export const ok = true;\n",
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    const clean = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(clean.ok, true);
    assert.equal(clean.blockingFindings.length, 0);

    fs.writeFileSync(
      path.join(dir, "scripts", "check.mjs"),
      "export const bad = '\u200B';\n",
    );
    const failed = runPolicyRatchets({
      rootDir: dir,
      mode: "auto",
      baseRef: "main",
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.blockingFindings.length, 1);
    assert.equal(failed.blockingFindings[0]?.file, "scripts/check.mjs");
    assert.equal(failed.blockingFindings[0]?.rule, "bidi-unicode");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-policy-ratchets honors explicit files filter and changedOnly for fast local checks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-ratchets-scoped-"));
  try {
    git(dir, ["init", "-b", "main"]);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src", "clean.mjs"),
      "export function ok(a, b) { return a + b; }\n",
    );
    fs.writeFileSync(
      path.join(dir, "src", "dirty.mjs"),
      "export function tooMany(a, b, c, d, e, f) { return a + b + c + d + e + f; }\n",
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "base"]);

    const scopedClean = runPolicyRatchets({
      rootDir: dir,
      mode: "enforcing",
      files: ["src/clean.mjs"],
    });
    assert.equal(scopedClean.ok, true);
    assert.equal(scopedClean.blockingFindings.length, 0);

    const scopedDirty = runPolicyRatchets({
      rootDir: dir,
      mode: "enforcing",
      files: ["src/dirty.mjs"],
    });
    assert.equal(scopedDirty.ok, false);
    assert.equal(scopedDirty.blockingFindings.length, 1);
    assert.equal(scopedDirty.blockingFindings[0]?.file, "src/dirty.mjs");

    assert.throws(
      () =>
        runPolicyRatchets({
          rootDir: dir,
          mode: "enforcing",
          files: ["../outside.mjs"],
        }),
      /escapes rootDir/u,
    );

    fs.writeFileSync(
      path.join(dir, "src", "clean.mjs"),
      "export function ok(a, b) { return a + b + 1; }\n",
    );
    const changedOnly = runPolicyRatchets({
      rootDir: dir,
      mode: "enforcing",
      changedOnly: true,
    });
    assert.equal(changedOnly.ok, true);
    assert.equal(changedOnly.blockingFindings.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check-policy-ratchets includes explicitly budgeted paths in auto-mode baseline snapshots", () => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "policy-ratchets-exact-budget-"),
  );
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "automation.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: {
          ratchets: {
            mode: "auto",
            contextBudgets: {
              "docs/guide.md": { maxLines: 1 },
            },
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, "docs", "guide.md"),
      "line one\nline two\n",
      "utf8",
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

    const unchanged = runPolicyRatchets({
      rootDir: dir,
      baseRef: "main",
      mode: "auto",
    });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.blockingFindings.length, 0);
    assert.equal(unchanged.advisoryFindings.length, 1);
    assert.equal(unchanged.advisoryFindings[0]?.file, "docs/guide.md");

    fs.writeFileSync(
      path.join(dir, "docs", "guide.md"),
      "line one\nline two\nline three\n",
      "utf8",
    );
    const grew = runPolicyRatchets({
      rootDir: dir,
      baseRef: "main",
      mode: "auto",
    });
    assert.equal(grew.ok, false);
    assert.equal(grew.blockingFindings.length, 1);
    assert.equal(grew.blockingFindings[0]?.file, "docs/guide.md");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a new suppression without a category and a reason blocks, and a moved one does not", () => {
  const directive = "# shellcheck disable=SC2086";
  const placesOf = (headFiles) => {
    let places = [];
    withRepo(
      { "a.sh": `${directive}\nls $a\n`, "b.sh": "ls\n" },
      headFiles,
      (dir) => {
        const { blockingFindings } = runPolicyRatchets({
          rootDir: dir,
          baseRef: "main",
        });
        places = blockingFindings.map(({ rule, file, line }) => [
          rule,
          file,
          line,
        ]);
      },
    );
    return places;
  };
  assert.deepEqual(placesOf({ "b.sh": `${directive}\nls $b\n` }), [
    ["no-suppression-growth", "b.sh", 1],
  ]);
  assert.deepEqual(
    placesOf({ "a.sh": "ls\n", "b.sh": `${directive}\nls $a\n` }),
    [],
  );
});
