import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand } from "./cli.mjs";

const BUNDLED_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-unblock-"));
}

test("resolve-config exports reviewers-trusted-bots and check-tools defaults and overrides", () => {
  const dir = makeTempDir();
  try {
    const def = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "unblock",
    });
    assert.deepEqual(JSON.parse(def.outputs["reviewers-trusted-bots"]), [
      "claude",
      "chatgpt-codex-connector",
    ]);
    assert.deepEqual(JSON.parse(def.outputs["check-tools"]), []);

    writeFileSync(
      path.join(dir, ".factory.json"),
      JSON.stringify({
        schemaVersion: 1,
        checks: { tools: ["shfmt", "typos", "zip"] },
        reviewers: { trustedBots: ["cursor-bugbot", "claude"] },
      }),
    );
    const custom = executeCommand({
      command: "resolve-config",
      workspaceDir: dir,
      stage: "work",
    });
    assert.deepEqual(JSON.parse(custom.outputs["reviewers-trusted-bots"]), [
      "cursor-bugbot",
      "claude",
    ]);
    assert.deepEqual(JSON.parse(custom.outputs["check-tools"]), [
      "shfmt",
      "typos",
      "zip",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate-resolved-threads enforces bot-only allowlist and verification_passed via artifact files", () => {
  const dir = makeTempDir();
  try {
    const contextFile = path.join(dir, "context.json");
    const outputFile = path.join(dir, "output.json");
    writeFileSync(
      contextFile,
      JSON.stringify({
        configuredReviewerBots: ["claude", "cursor-bugbot"],
        unresolvedThreads: [
          {
            id: "PRRT_bot_1",
            authorLogin: "cursor-bugbot[bot]",
            authorIsBot: true,
          },
          {
            id: "PRRT_human_1",
            authorLogin: "repo-owner",
            authorIsBot: false,
          },
        ],
      }),
    );
    writeFileSync(
      outputFile,
      JSON.stringify({
        status: "no-changes",
        verification_passed: true,
        resolved_threads: [
          { id: "PRRT_bot_1", reply: "Verified at HEAD in src/a.ts" },
          { id: "PRRT_human_1", reply: "Should not auto-resolve human thread" },
          { id: "PRRT_forged", reply: "Unknown ID" },
        ],
      }),
    );

    const allowed = executeCommand({
      command: "validate-resolved-threads",
      workspaceDir: dir,
      payload: {
        outputFile,
        contextFile,
        hasPatch: false,
        pushed: false,
      },
    });
    assert.deepEqual(JSON.parse(allowed.outputs["validated-threads-json"]), [
      { id: "PRRT_bot_1", reply: "Verified at HEAD in src/a.ts" },
    ]);
    assert.equal(allowed.outputs["rejected-thread-count"], "2");
    assert.equal(allowed.outputs["skipped-reason"], "");

    writeFileSync(
      outputFile,
      JSON.stringify({
        status: "no-changes",
        verification_passed: false,
        resolved_threads: [{ id: "PRRT_bot_1", reply: "Unverified claim" }],
      }),
    );
    const unverified = executeCommand({
      command: "validate-resolved-threads",
      workspaceDir: dir,
      payload: {
        outputFile,
        contextFile,
        hasPatch: false,
        pushed: false,
      },
    });
    assert.deepEqual(
      JSON.parse(unverified.outputs["validated-threads-json"]),
      [],
    );
    assert.equal(
      unverified.outputs["skipped-reason"],
      "verification-not-passed",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install-check-tools.sh enforces strict allowlist, version floors, isolated ruff install, and fail-soft exit", () => {
  const dir = makeTempDir();
  try {
    const fakeBin = path.join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    for (const sysTool of ["bash", "awk", "grep", "dirname"]) {
      const resolved = spawnSync("bash", ["-c", `command -v ${sysTool}`], {
        encoding: "utf8",
      }).stdout.trim();
      if (resolved) symlinkSync(resolved, path.join(fakeBin, sysTool));
    }
    writeFileSync(
      path.join(fakeBin, "shfmt"),
      "#!/usr/bin/env bash\necho v3.14.1\n",
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(fakeBin, "shellcheck"),
      "#!/usr/bin/env bash\necho 'ShellCheck - shell script analysis tool'\necho 'version: 0.9.0'\n",
      { mode: 0o755 },
    );
    const scriptPath = path.join(
      BUNDLED_ROOT,
      ".github",
      "actions",
      "run-factory-core",
      "install-check-tools.sh",
    );
    const scriptBody = readFileSync(scriptPath, "utf8");
    assert.match(scriptBody, /PYTHONSAFEPATH=1 python3 -I -m pip install/u);
    assert.match(scriptBody, /mktemp -d "\$runtime_root\/install-ruff/u);

    const ghPath = path.join(dir, "github_path");
    const run = spawnSync(path.join(fakeBin, "bash"), [scriptPath], {
      encoding: "utf8",
      env: {
        PATH: fakeBin,
        RUNNER_TEMP: dir,
        RUNNER_OS: "UnsupportedOS",
        RUNNER_ARCH: "X64",
        GITHUB_PATH: ghPath,
        FACTORY_CHECK_TOOLS: '["shfmt","shellcheck","typos","zip","evil-tool"]',
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /ignoring unallowlisted check tool 'evil-tool'/u);
    assert.match(
      run.stderr,
      /failed to install optional check tool 'shellcheck'; continuing without it/u,
    );
    assert.match(
      run.stderr,
      /failed to install optional check tool 'typos'; continuing without it/u,
    );
    assert.match(
      run.stderr,
      /failed to install optional check tool 'zip'; continuing without it/u,
    );
    assert.doesNotMatch(
      run.stderr,
      /failed to install optional check tool 'shfmt'/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
