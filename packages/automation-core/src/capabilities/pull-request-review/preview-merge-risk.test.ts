import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

import {
  extractMergeRiskConfigFromJson,
  formatMergeRiskPreviewText,
  PREVIEW_EXIT_HOLD,
  PREVIEW_EXIT_OK,
  type PreviewMergeRiskAdapters,
  parseGitDiffRawNumstatZ,
  parsePreviewMergeRiskArgs,
  runPreviewMergeRisk,
} from "./preview-merge-risk.ts";

function makeAdapters(overrides: Partial<PreviewMergeRiskAdapters> = {}): PreviewMergeRiskAdapters {
  return {
    readGitDiffZ: () => "",
    readTextFile: () => null,
    joinPath: (...segments) => path.posix.join(...segments),
    ...overrides,
  };
}

test("parseGitDiffRawNumstatZ parses edits, renames, copies, binaries, and paths with spaces", () => {
  const raw = [
    ":100644 100644 1111111 2222222 M\0src/app file.ts\0",
    ":100644 100644 1111111 2222222 R100\0automation.json\0docs/moved.txt\0",
    ":100644 100644 1111111 2222222 C100\0.github/workflows/ci.yml\0docs/sample.txt\0",
    ":000000 100644 0000000 3333333 A\0assets/logo.png\0",
    "12\t3\tsrc/app file.ts\0",
    "0\t0\t\0automation.json\0docs/moved.txt\0",
    "5\t0\t\0.github/workflows/ci.yml\0docs/sample.txt\0",
    "-\t-\tassets/logo.png\0",
  ].join("");

  const files = parseGitDiffRawNumstatZ(raw);
  assert.deepEqual(files, [
    {
      filename: "src/app file.ts",
      status: "M",
      additions: 12,
      deletions: 3,
      changes: 15,
    },
    {
      filename: "docs/moved.txt",
      oldFilename: "automation.json",
      status: "R100",
      additions: 0,
      deletions: 0,
      changes: 0,
    },
    {
      filename: "docs/sample.txt",
      oldFilename: ".github/workflows/ci.yml",
      status: "C100",
      additions: 5,
      deletions: 0,
      changes: 5,
    },
    {
      filename: "assets/logo.png",
      status: "A",
      additions: 0,
      deletions: 0,
      changes: 0,
    },
  ]);
});

test("parsePreviewMergeRiskArgs parses flags and rejects invalid combinations", () => {
  const parsed = parsePreviewMergeRiskArgs(
    [
      "--base",
      "origin/main",
      "--repo",
      "/repo",
      "--escalate-on",
      "security-path,billing",
      "--json",
      "--fail-on-hold",
    ],
    "/cwd",
  );
  assert.equal(parsed.baseRef, "origin/main");
  assert.equal(parsed.repoDir, "/repo");
  assert.deepEqual(parsed.escalateOnOverride, ["security-path", "billing"]);
  assert.equal(parsed.json, true);
  assert.equal(parsed.failOnHold, true);

  assert.throws(
    () => parsePreviewMergeRiskArgs(["--staged", "--base", "origin/main"], "/cwd"),
    /Cannot combine --staged and --base/u,
  );
  assert.throws(
    () => parsePreviewMergeRiskArgs(["--base", "origin/main", "src/a.ts"], "/cwd"),
    /Cannot combine explicit file arguments/u,
  );
  assert.throws(() => parsePreviewMergeRiskArgs(["--unknown-flag"], "/cwd"), /Unknown option/u);
});

test("runPreviewMergeRisk evaluates explicit paths, config discovery, renames, and formatting", () => {
  const configText = JSON.stringify({
    schemaVersion: 1,
    stages: {
      "merge-risk": {
        enabled: true,
        escalateOn: ["security-path", "billing"],
      },
    },
  });

  const benign = runPreviewMergeRisk(
    parsePreviewMergeRiskArgs(
      [
        "dot_local/bin/configure-azure-cli-extensions",
        "plugins/cloud/skills/azure-cli/reference/commands.md",
      ],
      "/repo",
    ),
    makeAdapters({
      readTextFile: (p) => (p === "/repo/automation.json" ? configText : null),
    }),
  );
  assert.equal(benign.willHold, false);
  assert.equal(benign.assessment.tier, "low");
  assert.deepEqual(benign.holdPathFloorMatches, []);
  assert.equal(benign.configSource, "/repo/automation.json");

  const renameOutOfFloor = runPreviewMergeRisk(
    parsePreviewMergeRiskArgs(["--base", "origin/main"], "/repo"),
    makeAdapters({
      readGitDiffZ: () =>
        ":100644 100644 1111111 2222222 R100\x00.github/workflows/ci.yml\x00docs/old.txt\x000\t0\t\x00.github/workflows/ci.yml\x00docs/old.txt\x00",
      readTextFile: (p) => (p === "/repo/automation.json" ? configText : null),
    }),
  );
  assert.equal(renameOutOfFloor.willHold, true);
  assert.deepEqual(renameOutOfFloor.holdPathFloorMatches, [".github/workflows/ci.yml"]);
  assert.match(
    formatMergeRiskPreviewText(renameOutOfFloor),
    /HOLD_PATH_FLOOR: \.github\/workflows\/ci\.yml/u,
  );

  const extracted = extractMergeRiskConfigFromJson(
    JSON.stringify({ stages: { mergeRisk: { enabled: false, escalateOn: ["billing"] } } }),
    "automation.json",
  );
  assert.equal(extracted.mergeRiskEnabled, false);
  assert.deepEqual(extracted.escalateOn, ["billing"]);

  assert.throws(
    () =>
      runPreviewMergeRisk(
        parsePreviewMergeRiskArgs(["--config", "/missing/automation.json", "src/a.ts"], "/repo"),
        makeAdapters({ readTextFile: () => null }),
      ),
    /Config file not found/u,
  );

  const dotSlashFloor = runPreviewMergeRisk(
    parsePreviewMergeRiskArgs(["./automation.json"], "/repo"),
    makeAdapters({
      readTextFile: (p) => (p === "/repo/automation.json" ? configText : null),
    }),
  );
  assert.equal(dotSlashFloor.willHold, true);
  assert.deepEqual(dotSlashFloor.holdPathFloorMatches, ["automation.json"]);

  assert.throws(
    () =>
      runPreviewMergeRisk(parsePreviewMergeRiskArgs(["../outside.ts"], "/repo"), makeAdapters()),
    /Invalid repository-relative path/u,
  );
});

test("preview-merge-risk CLI outputs valid JSON, exits with 2 on --fail-on-hold, and rejects flag-like --base refs", () => {
  const repoRoot = findRepoRoot();
  const cliScript = path.join(
    repoRoot,
    "packages",
    "automation-core",
    "scripts",
    "preview-merge-risk.ts",
  );

  const stdout = execFileSync(
    process.execPath,
    [cliScript, "--repo", repoRoot, "--json", "dot_local/bin/configure-azure-cli-extensions"],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(stdout) as {
    willHold: boolean;
    policyPartial: boolean;
    assessment: { tier: string };
    policyDecision: { changeDirection: { direction: string } };
  };
  assert.equal(parsed.willHold, false);
  assert.equal(parsed.policyPartial, true);
  assert.equal(parsed.policyDecision.changeDirection.direction, "unknown");
  assert.equal(parsed.assessment.tier, "low");

  let holdExitCode = PREVIEW_EXIT_OK;
  try {
    execFileSync(
      process.execPath,
      [cliScript, "--repo", repoRoot, "--fail-on-hold", "automation.json"],
      { encoding: "utf8" },
    );
  } catch (error) {
    holdExitCode = (error as { status?: number }).status ?? -1;
  }
  assert.equal(holdExitCode, PREVIEW_EXIT_HOLD);

  let badBaseExitCode = PREVIEW_EXIT_OK;
  try {
    execFileSync(process.execPath, [cliScript, "--repo", repoRoot, "--base", "--output=/tmp/pwn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    badBaseExitCode = (error as { status?: number }).status ?? -1;
  }
  assert.equal(badBaseExitCode, 1);
});
