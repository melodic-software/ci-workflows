import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { RELEASE_SIGNER_FINGERPRINT } from "../install-claude-code/install.cjs";

const ACTION_DIR = path.resolve(import.meta.dirname);
const REPO_ROOT = path.resolve(ACTION_DIR, "../../..");

function createCleanRunnerTree(tmp: string): string {
  const cleanRoot = path.join(tmp, "repo");
  mkdirSync(path.join(cleanRoot, ".github", "actions"), { recursive: true });
  mkdirSync(path.join(cleanRoot, "packages", "automation-core"), {
    recursive: true,
  });
  cpSync(path.join(REPO_ROOT, "package.json"), path.join(cleanRoot, "package.json"));
  cpSync(path.join(REPO_ROOT, "package-lock.json"), path.join(cleanRoot, "package-lock.json"));
  cpSync(
    path.join(REPO_ROOT, "packages", "automation-core", "package.json"),
    path.join(cleanRoot, "packages", "automation-core", "package.json"),
  );
  cpSync(
    path.join(REPO_ROOT, "packages", "automation-core", "src"),
    path.join(cleanRoot, "packages", "automation-core", "src"),
    { recursive: true },
  );
  cpSync(ACTION_DIR, path.join(cleanRoot, ".github", "actions", "run-automation-core"), {
    recursive: true,
  });
  mkdirSync(path.join(cleanRoot, ".github", "scripts"), { recursive: true });
  for (const script of ["merge-action-options.mts", "workflow-commands.cjs"]) {
    cpSync(
      path.join(REPO_ROOT, ".github", "scripts", script),
      path.join(cleanRoot, ".github", "scripts", script),
    );
  }
  return cleanRoot;
}

function lockHashOf(cleanRoot: string): string {
  return createHash("sha256")
    .update(readFileSync(path.join(cleanRoot, "package-lock.json")))
    .digest("hex");
}

function writeFakeProvisioningBins(
  fakeBin: string,
  npmLogPath: string,
  nodeModulesSrc: string,
): void {
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(
    path.join(fakeBin, "claude"),
    [
      "#!/usr/bin/env bash",
      "cat <<'JSON'",
      '{"type":"result","num_turns":1,"structured_output":{"verdict":"pass"},"result":"Reviewed","usage":{"input_tokens":10,"output_tokens":5}}',
      "JSON",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const fakeNpmScript = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(npmLogPath)}, argv.join(" ") + "\\n", "utf8");
const prefixIdx = argv.indexOf("--prefix");
const prefixDir = prefixIdx >= 0 ? argv[prefixIdx + 1] : process.cwd();
if (argv[0] === "ci") {
  for (const dep of ["ajv", "ajv-formats", "fast-deep-equal", "fast-uri", "json-schema-traverse", "require-from-string"]) {
    fs.cpSync(path.join(${JSON.stringify(nodeModulesSrc)}, dep), path.join(prefixDir, "node_modules", dep), { recursive: true });
  }
}
`;
  writeFileSync(path.join(fakeBin, "npm"), fakeNpmScript, { mode: 0o755 });
}

function writeFakeClaudeRelease(fakeBin: string): void {
  const claude = "#!/usr/bin/env bash\necho 9.9.9-signed\n";
  const manifest = JSON.stringify({
    version: "9.9.9",
    platforms: {
      [`${process.platform}-${process.arch}`]: {
        binary: "claude",
        checksum: createHash("sha256").update(claude).digest("hex"),
      },
    },
  });
  writeFileSync(
    path.join(fakeBin, "curl"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const url = args.at(-1);
const body = url.endsWith("/latest")
  ? "9.9.9"
  : url.endsWith("/manifest.json")
    ? ${JSON.stringify(manifest)}
    : ${JSON.stringify(claude)};
require("node:fs").writeFileSync(args[args.indexOf("-o") + 1], body);
`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(fakeBin, "gpg"),
    [
      "#!/usr/bin/env bash",
      '[[ " $* " == *" --verify "* ]] || exit 0',
      '[[ -z "$FAKE_BAD_SIGNATURE" ]] || exit 1',
      "echo '[GNUPG:] GOODSIG x'",
      `echo '[GNUPG:] VALIDSIG ${RELEASE_SIGNER_FINGERPRINT}'`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
}

function installProviderCli(
  tmp: string,
  env: Readonly<Record<string, string>>,
): { status: number | null; stdout: string; ghPath: string; npmLog: string } {
  const fakeBin = path.join(tmp, "bin");
  const npmLog = path.join(tmp, "npm.log");
  const ghPath = path.join(tmp, "github-path.txt");
  writeFakeProvisioningBins(fakeBin, npmLog, path.join(REPO_ROOT, "node_modules"));
  writeFakeClaudeRelease(fakeBin);
  writeFileSync(npmLog, "");
  writeFileSync(ghPath, "");
  const { GITHUB_OUTPUT: _, ...inherited } = process.env;
  const run = spawnSync("bash", [path.join(ACTION_DIR, "install-provider-cli.sh")], {
    encoding: "utf8",
    env: {
      ...inherited,
      PATH: `${fakeBin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      AUTOMATION_PROVIDER_CLI_CACHE_DIR: path.join(tmp, "cli-cache"),
      GITHUB_PATH: ghPath,
      ...env,
    },
  });
  return {
    status: run.status,
    stdout: run.stdout,
    ghPath: readFileSync(ghPath, "utf8"),
    npmLog: readFileSync(npmLog, "utf8"),
  };
}

test("install-provider-cli.sh installs the signed Claude Code over one already on PATH, without npm", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-provider-claude-"));
  try {
    const run = installProviderCli(tmp, {
      PROVIDER_NAME: "anthropic",
      HAS_CLAUDE_CREDENTIAL: "true",
    });
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /^9\.9\.9-signed$/mu);
    assert.equal(run.ghPath, `${path.join(tmp, "cli-cache", "claude")}\n`);
    assert.equal(run.npmLog, "");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("install-provider-cli.sh fails when the Claude Code signature is bad, and never falls back to npm", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-provider-unsigned-"));
  try {
    const run = installProviderCli(tmp, {
      PROVIDER_NAME: "claude",
      HAS_CLAUDE_CREDENTIAL: "true",
      FAKE_BAD_SIGNATURE: "1",
    });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /^::error title=install-claude-code::gpg/mu);
    assert.equal(run.ghPath, "");
    assert.equal(run.npmLog, "");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("install-provider-cli.sh handles missing credentials, preinstalled codex/gemini CLIs, and refuses unknown providers without npm", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-provider-none-"));
  try {
    for (const [provider, env, status] of [
      ["claude", { HAS_CLAUDE_CREDENTIAL: "false" }, 0],
      ["codex", { HAS_CODEX_CREDENTIAL: "false" }, 0],
      ["codex", { HAS_CODEX_CREDENTIAL: "true" }, 1],
      ["gemini", { HAS_GEMINI_CREDENTIAL: "false" }, 0],
      ["gemini", { HAS_GEMINI_CREDENTIAL: "true" }, 1],
      ["opencode", { HAS_CLAUDE_CREDENTIAL: "true" }, 1],
    ] as const) {
      const run = installProviderCli(tmp, {
        PROVIDER_NAME: provider,
        ...env,
      });
      assert.equal(run.status, status, `${provider} (${JSON.stringify(env)})`);
      assert.equal(run.ghPath, "");
      assert.equal(run.npmLog, "");
    }

    const preinstalledDir = path.join(tmp, "preinstalled-bin");
    mkdirSync(preinstalledDir, { recursive: true });
    writeFileSync(path.join(preinstalledDir, "codex"), "#!/usr/bin/env bash\nexit 0\n", {
      mode: 0o755,
    });
    writeFileSync(path.join(preinstalledDir, "gemini"), "#!/usr/bin/env bash\necho '0.74.1'\n", {
      mode: 0o755,
    });
    const basePath = `${preinstalledDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
    for (const [provider, credEnv] of [
      ["codex", { HAS_CODEX_CREDENTIAL: "true" }],
      ["gemini", { HAS_GEMINI_CREDENTIAL: "true" }],
    ] as const) {
      const run = spawnSync("bash", [path.join(ACTION_DIR, "install-provider-cli.sh")], {
        encoding: "utf8",
        env: {
          PATH: basePath,
          PROVIDER_NAME: provider,
          ...credEnv,
        },
      });
      assert.equal(run.status, 0, `${provider} preinstalled should exit 0: ${run.stderr}`);
    }

    const oldGeminiDir = path.join(tmp, "old-gemini-bin");
    mkdirSync(oldGeminiDir, { recursive: true });
    writeFileSync(path.join(oldGeminiDir, "gemini"), "#!/usr/bin/env bash\necho '0.29.0'\n", {
      mode: 0o755,
    });
    const oldRun = spawnSync("bash", [path.join(ACTION_DIR, "install-provider-cli.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${oldGeminiDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        PROVIDER_NAME: "gemini",
        HAS_GEMINI_CREDENTIAL: "true",
      },
    });
    assert.equal(oldRun.status, 1, "gemini < 0.30.0 must be refused");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("run-cli.sh provisions and resolves Ajv runtime deps on clean runners without node_modules", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-clean-runner-"));
  try {
    const cleanRoot = createCleanRunnerTree(tmp);
    const fakeBin = path.join(tmp, "bin");
    const npmLog = path.join(tmp, "npm.log");
    const depsCache = path.join(tmp, "deps-cache");
    const ghOut = path.join(tmp, "github-output.txt");
    const ghSummary = path.join(tmp, "github-summary.md");
    const promptPath = path.join(tmp, "prompt.md");
    const schemaPath = path.join(tmp, "schema.json");
    writeFileSync(promptPath, "Review changes carefully.", "utf8");
    writeFileSync(
      schemaPath,
      JSON.stringify({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["verdict"],
        properties: { verdict: { type: "string", enum: ["pass", "fail"] } },
      }),
      "utf8",
    );
    writeFakeProvisioningBins(fakeBin, npmLog, path.join(REPO_ROOT, "node_modules"));

    const nodeDir = path.dirname(process.execPath);
    const cleanActionDir = path.join(cleanRoot, ".github", "actions", "run-automation-core");
    const invokeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBin}:${nodeDir}:/usr/bin:/bin`,
      HOME: path.join(tmp, "home"),
      RUNNER_TEMP: tmp,
      GITHUB_WORKSPACE: cleanRoot,
      GITHUB_OUTPUT: ghOut,
      GITHUB_STEP_SUMMARY: ghSummary,
      AUTOMATION_COMMAND: "invoke-agent-adapter",
      AUTOMATION_STAGE: "code-review",
      AUTOMATION_WRITE_SUMMARY: "false",
      AUTOMATION_RUNTIME_DEPS_CACHE_DIR: depsCache,
      CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-secret",
      AUTOMATION_INVOKE_PROVIDER_ID: "claude",
      AUTOMATION_INVOKE_CREDENTIAL_KIND: "subscription",
      AUTOMATION_INVOKE_PROMPT_PATH: promptPath,
      AUTOMATION_INVOKE_SCHEMA_PATH: schemaPath,
      AUTOMATION_INVOKE_TOOLS: '["Read"]',
      AUTOMATION_INVOKE_ALLOWED_TOOLS: '["Read"]',
    };
    delete invokeEnv.NODE_PATH;
    delete invokeEnv.AUTOMATION_CORE_DEPS_DIR;

    const bareOut = path.join(tmp, "github-output-bare.txt");
    const bareRes = spawnSync(process.execPath, [path.join(cleanActionDir, "cli.ts")], {
      cwd: cleanRoot,
      env: { ...invokeEnv, GITHUB_OUTPUT: bareOut },
      encoding: "utf8",
    });
    assert.notEqual(bareRes.status, 0);
    assert.match(bareRes.stderr, /Cannot find (package|module) 'ajv/u);

    const wrappedRes = spawnSync("bash", [path.join(cleanActionDir, "run-cli.sh")], {
      cwd: cleanRoot,
      env: invokeEnv,
      encoding: "utf8",
    });
    assert.equal(wrappedRes.status, 0, wrappedRes.stderr);

    const outText = readFileSync(ghOut, "utf8");
    assert.match(outText, /^outcome=success$/mu);
    const structuredMatch = /^structured-output-file=(.+)$/mu.exec(outText);
    assert.ok(structuredMatch?.[1]);
    assert.equal(existsSync(structuredMatch[1]), true);
    assert.deepEqual(JSON.parse(readFileSync(structuredMatch[1], "utf8")), {
      verdict: "pass",
    });

    const cachedRes = spawnSync("bash", [path.join(cleanActionDir, "ensure-runtime-deps.sh")], {
      cwd: cleanRoot,
      env: invokeEnv,
      encoding: "utf8",
    });
    assert.equal(cachedRes.status, 0, cachedRes.stderr);
    const npmCalls = readFileSync(npmLog, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(npmCalls.length, 1);
    assert.match(npmCalls[0] ?? "", /--omit=dev --ignore-scripts/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ensure-runtime-deps.sh returns cached $RUNNER_TEMP deps via .ready fast-path without invoking node", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-ready-fastpath-"));
  try {
    const cleanRoot = createCleanRunnerTree(tmp);
    const depsCache = path.join(tmp, "deps-cache");
    const fakeBin = path.join(tmp, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });

    const lockHash = lockHashOf(cleanRoot);
    const readyDir = path.join(depsCache, lockHash);
    mkdirSync(path.join(readyDir, "node_modules", "ajv"), { recursive: true });
    mkdirSync(path.join(readyDir, "node_modules", "ajv-formats"), {
      recursive: true,
    });
    writeFileSync(path.join(readyDir, ".ready"), "", "utf8");

    writeFileSync(
      path.join(fakeBin, "node"),
      "#!/usr/bin/env bash\necho 'node must not be spawned on .ready fast-path' >&2\nexit 99\n",
      { mode: 0o755 },
    );

    const cleanActionDir = path.join(cleanRoot, ".github", "actions", "run-automation-core");
    const res = spawnSync("bash", [path.join(cleanActionDir, "ensure-runtime-deps.sh")], {
      cwd: cleanRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:/usr/bin:/bin`,
        AUTOMATION_RUNTIME_DEPS_CACHE_DIR: depsCache,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), readyDir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

const STOP_PROVISIONING = 7;

function provisionWith(
  tmp: string,
  npmScript: readonly string[],
  extraBins: Readonly<Record<string, readonly string[]>> = {},
): { readonly result: string; readonly lockOwner: string | null } {
  const cleanRoot = createCleanRunnerTree(tmp);
  const depsCache = path.join(tmp, "deps-cache");
  const fakeBin = path.join(tmp, "bin");
  const resultFile = path.join(tmp, "result");
  const lockHash = lockHashOf(cleanRoot);
  const lockPath = path.join(depsCache, `${lockHash}.lock`);
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(resultFile, "");
  for (const [name, lines] of [
    ["sleep", ["exec /usr/bin/env PATH=/usr/bin:/bin sleep 0.05"]],
    ["npm", [...npmScript, `exit ${STOP_PROVISIONING}`]],
    ...Object.entries(extraBins),
  ] as const) {
    writeFileSync(
      path.join(fakeBin, name),
      ["#!/usr/bin/env bash", `lock="${lockPath}"`, ...lines, ""].join("\n"),
      { mode: 0o755 },
    );
  }
  const run = spawnSync(
    "bash",
    [path.join(cleanRoot, ".github/actions/run-automation-core/ensure-runtime-deps.sh")],
    {
      cwd: cleanRoot,
      encoding: "utf8",
      env: {
        PATH: `${fakeBin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
        AUTOMATION_RUNTIME_DEPS_CACHE_DIR: depsCache,
        RESULT_FILE: resultFile,
      },
    },
  );
  assert.equal(run.status, STOP_PROVISIONING, run.stderr);
  const [lock] = readdirSync(depsCache).filter((f) => f.endsWith(".lock"));
  return {
    result: readFileSync(resultFile, "utf8"),
    lockOwner: lock ? readFileSync(path.join(depsCache, lock, "owner"), "utf8") : null,
  };
}

test("ensure-runtime-deps.sh keeps its lock fresh for as long as npm ci runs, then releases it", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-lock-refresh-"));
  try {
    const { result, lockOwner } = provisionWith(tmp, [
      "touch -d '5 minutes ago' \"$lock\"",
      "for _ in {1..200}; do",
      '  [[ -n "$(find "$lock" -maxdepth 0 -mmin +2)" ]] || { echo fresh >"$RESULT_FILE"; break; }',
      "  sleep",
      "done",
    ]);
    assert.equal(result, "fresh\n");
    assert.equal(lockOwner, null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ensure-runtime-deps.sh leaves a lock another process took over", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-lock-owner-"));
  try {
    const { lockOwner } = provisionWith(tmp, [
      'rm -rf "$lock" && mkdir "$lock" && echo other >"$lock/owner"',
    ]);
    assert.equal(lockOwner, "other\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ensure-runtime-deps.sh waits again when its new lock is removed before it is marked", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-lock-lost-"));
  try {
    const { result, lockOwner } = provisionWith(tmp, ['echo installed >>"$RESULT_FILE"'], {
      mkdir: [
        '/bin/mkdir "$@" || exit',
        '[[ "$1" == "$lock" && ! -s "$RESULT_FILE" ]] || exit 0',
        'echo lost >"$RESULT_FILE"',
        'rmdir "$lock"',
      ],
    });
    assert.equal(result, "lost\ninstalled\n");
    assert.equal(lockOwner, null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ensure-runtime-deps.sh keeps a live lock when find succeeds without listing it", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-lock-fresh-"));
  try {
    const { result, lockOwner } = provisionWith(tmp, ['echo installed >>"$RESULT_FILE"'], {
      chmod: ['mkdir "$lock" && echo live >"$lock/owner"'],
      find: ['echo checked >"$RESULT_FILE"'],
      sleep: [`[[ ! -s "$RESULT_FILE" ]] || exit ${STOP_PROVISIONING}`],
    });
    assert.equal(result, "checked\n");
    assert.equal(lockOwner, "live\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ensure-runtime-deps.sh does not remove a live lock that replaced the stale one it saw", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-lock-replaced-"));
  try {
    const { result } = provisionWith(tmp, ['echo installed >>"$RESULT_FILE"'], {
      sleep: [
        '[[ -e "$lock/owner.live" ]] || exit 0',
        'echo kept >>"$RESULT_FILE"',
        'rm -r "$lock"',
      ],
      chmod: [
        '/bin/chmod "$@"',
        '[[ -s "$RESULT_FILE" ]] && exit',
        'echo stale >"$RESULT_FILE"',
        'mkdir "$lock" && echo old >"$lock/owner.old"',
      ],
      find: ['rm "$lock/owner.old" && echo live >"$lock/owner.live"', 'echo "$lock"'],
    });
    assert.equal(result, "stale\nkept\ninstalled\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
