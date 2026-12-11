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

    const npmFakeBin = path.join(dir, "npm-bin");
    mkdirSync(npmFakeBin, { recursive: true });
    for (const sysTool of [
      "bash",
      "awk",
      "grep",
      "dirname",
      "install",
      "mkdir",
      "chmod",
      "mktemp",
      "rm",
    ]) {
      const resolved = spawnSync("bash", ["-c", `command -v ${sysTool}`], {
        encoding: "utf8",
      }).stdout.trim();
      if (resolved) symlinkSync(resolved, path.join(npmFakeBin, sysTool));
    }
    const npmLog = path.join(dir, "npm-check-tools.log");
    writeFileSync(
      path.join(npmFakeBin, "npm"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `printf '%s\\n' "$*" >> "${npmLog}"`,
        'prefix=""',
        'pkg=""',
        "while [[ $# -gt 0 ]]; do",
        '  if [[ "$1" == "--prefix" ]]; then prefix="$2"; shift 2; else pkg="$1"; shift; fi',
        "done",
        'bin_name="$(printf "%s" "$pkg" | awk -F@ \'{print $1}\')"',
        'mkdir -p "$prefix/node_modules/.bin"',
        'printf "#!/usr/bin/env bash\\necho ok\\n" > "$prefix/node_modules/.bin/$bin_name"',
        'chmod +x "$prefix/node_modules/.bin/$bin_name"',
      ].join("\n"),
      { mode: 0o755 },
    );
    const npmGhPath = path.join(dir, "npm_github_path");
    const npmRun = spawnSync(path.join(npmFakeBin, "bash"), [scriptPath], {
      encoding: "utf8",
      env: {
        PATH: npmFakeBin,
        RUNNER_TEMP: dir,
        GITHUB_PATH: npmGhPath,
        FACTORY_CHECK_TOOLS: '["markdownlint-cli2","pyright","pytest"]',
      },
    });
    assert.equal(npmRun.status, 0, npmRun.stderr);
    assert.match(
      npmRun.stderr,
      /failed to install optional check tool 'pytest'; continuing without it/u,
    );
    const npmLogText = readFileSync(npmLog, "utf8");
    assert.match(npmLogText, /--ignore-scripts.*markdownlint-cli2@0\.23\.3/u);
    assert.match(npmLogText, /--ignore-scripts.*pyright@1\.1\.414/u);
    const ghPathLines = readFileSync(npmGhPath, "utf8").trim().split("\n");
    assert.equal(ghPathLines.length, 2);
    assert.match(
      ghPathLines[0],
      /npm-markdownlint-cli2-0\.23\.3\/node_modules\/\.bin$/u,
    );
    assert.match(
      ghPathLines[1],
      /npm-pyright-1\.1\.414\/node_modules\/\.bin$/u,
    );

    writeFileSync(
      path.join(npmFakeBin, "ruff"),
      "#!/usr/bin/env bash\necho 'ruff 0.1.0'\n",
      { mode: 0o755 },
    );
    const staleRuffRun = spawnSync(
      path.join(npmFakeBin, "bash"),
      [scriptPath],
      {
        encoding: "utf8",
        env: {
          PATH: npmFakeBin,
          RUNNER_TEMP: dir,
          GITHUB_PATH: npmGhPath,
          FACTORY_CHECK_TOOLS: '["ruff"]',
        },
      },
    );
    assert.equal(staleRuffRun.status, 0, staleRuffRun.stderr);
    assert.match(
      staleRuffRun.stderr,
      /failed to install optional check tool 'ruff'/u,
    );

    writeFileSync(
      path.join(npmFakeBin, "ruff"),
      "#!/usr/bin/env bash\necho 'ruff 0.16.10'\n",
      { mode: 0o755 },
    );
    const freshRuffRun = spawnSync(
      path.join(npmFakeBin, "bash"),
      [scriptPath],
      {
        encoding: "utf8",
        env: {
          PATH: npmFakeBin,
          RUNNER_TEMP: dir,
          GITHUB_PATH: npmGhPath,
          FACTORY_CHECK_TOOLS: '["ruff"]',
        },
      },
    );
    assert.equal(freshRuffRun.status, 0, freshRuffRun.stderr);
    assert.doesNotMatch(
      freshRuffRun.stderr,
      /failed to install optional check tool 'ruff'/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install-provider-cli.sh resolves packages/versions from manifest, enforces validation, and reuses version-scoped cache", () => {
  const dir = makeTempDir();
  try {
    const actionDir = path.join(
      BUNDLED_ROOT,
      ".github",
      "actions",
      "run-factory-core",
    );
    const scriptPath = path.join(actionDir, "install-provider-cli.sh");
    const manifestPath = path.join(actionDir, "provider-cli-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const agentLegText = readFileSync(
      path.join(BUNDLED_ROOT, ".github", "workflows", "_agent-leg.yml"),
      "utf8",
    );
    assert.match(
      agentLegText,
      new RegExp(
        `codex-cli-version:[\\s\\S]*?default:\\s*${manifest.providers.codex.defaultVersion.replaceAll(".", "\\.")}`,
        "u",
      ),
    );
    assert.match(
      agentLegText,
      new RegExp(
        `gemini-cli-version:[\\s\\S]*?default:\\s*${manifest.providers.gemini.defaultVersion.replaceAll(".", "\\.")}`,
        "u",
      ),
    );

    const fakeBin = path.join(dir, "bin");
    mkdirSync(fakeBin, { recursive: true });
    for (const sysTool of [
      "bash",
      "chmod",
      "dirname",
      "grep",
      "mkdir",
      "node",
    ]) {
      const resolved = spawnSync("bash", ["-c", `command -v ${sysTool}`], {
        encoding: "utf8",
      }).stdout.trim();
      if (resolved) symlinkSync(resolved, path.join(fakeBin, sysTool));
    }
    const npmLog = path.join(dir, "npm.log");
    writeFileSync(
      path.join(fakeBin, "npm"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `printf '%s\\n' "$*" >> "${npmLog}"`,
        'prefix=""',
        "while [[ $# -gt 0 ]]; do",
        '  if [[ "$1" == "--prefix" ]]; then prefix="$2"; shift 2; else shift; fi',
        "done",
        'mkdir -p "$prefix/node_modules/.bin"',
        'printf "#!/usr/bin/env bash\\necho ok\\n" > "$prefix/node_modules/.bin/codex"',
        'chmod +x "$prefix/node_modules/.bin/codex"',
      ].join("\n"),
      { mode: 0o755 },
    );

    const runScript = (env) =>
      spawnSync(path.join(fakeBin, "bash"), [scriptPath], {
        encoding: "utf8",
        env: { PATH: fakeBin, RUNNER_TEMP: dir, ...env },
      });

    const unsupported = runScript({ ADAPTER: "evil" });
    assert.equal(unsupported.status, 1);
    assert.match(unsupported.stderr, /Unsupported non-claude adapter: evil/u);

    const customCmd = runScript({ ADAPTER: "custom-command" });
    assert.equal(customCmd.status, 0);

    const missingCred = runScript({
      ADAPTER: "codex",
      HAS_OPENAI_KEY: "false",
    });
    assert.equal(missingCred.status, 0);
    assert.match(missingCred.stderr, /OPENAI_API_KEY secret is unset/u);

    const badVer = runScript({
      ADAPTER: "codex",
      HAS_OPENAI_KEY: "true",
      CODEX_CLI_VERSION: "latest",
    });
    assert.equal(badVer.status, 1);
    assert.match(badVer.stderr, /Invalid codex-cli-version: latest/u);

    const ghPath = path.join(dir, "github_path");
    const firstInstall = runScript({
      ADAPTER: "codex",
      HAS_OPENAI_KEY: "true",
      GITHUB_PATH: ghPath,
    });
    assert.equal(firstInstall.status, 0, firstInstall.stderr);
    const expectedBinDir = path.join(
      dir,
      "factory-provider-cli",
      `codex-${manifest.providers.codex.defaultVersion}`,
      "node_modules",
      ".bin",
    );
    assert.equal(readFileSync(ghPath, "utf8").trim(), expectedBinDir);
    assert.match(
      readFileSync(npmLog, "utf8"),
      new RegExp(
        `--ignore-scripts @openai/codex@${manifest.providers.codex.defaultVersion.replaceAll(".", "\\.")}`,
        "u",
      ),
    );

    const cachedHit = runScript({
      ADAPTER: "codex",
      HAS_OPENAI_KEY: "true",
      GITHUB_PATH: ghPath,
    });
    assert.equal(cachedHit.status, 0, cachedHit.stderr);
    assert.equal(
      readFileSync(npmLog, "utf8").trim().split("\n").length,
      1,
      "cached provider CLI should not re-run npm install",
    );
    assert.equal(
      readFileSync(ghPath, "utf8").trim().split("\n").length,
      1,
      "GITHUB_PATH should be deduplicated",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
