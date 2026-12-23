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

const ACTION_DIR = path.resolve(import.meta.dirname);
const REPO_ROOT = path.resolve(ACTION_DIR, "../../..");

function createCleanRunnerTree(tmp: string): string {
  const cleanRoot = path.join(tmp, "repo");
  mkdirSync(path.join(cleanRoot, ".github", "actions"), { recursive: true });
  mkdirSync(path.join(cleanRoot, "packages", "automation-core"), {
    recursive: true,
  });
  cpSync(
    path.join(REPO_ROOT, "package.json"),
    path.join(cleanRoot, "package.json"),
  );
  cpSync(
    path.join(REPO_ROOT, "package-lock.json"),
    path.join(cleanRoot, "package-lock.json"),
  );
  cpSync(
    path.join(REPO_ROOT, "packages", "automation-core", "package.json"),
    path.join(cleanRoot, "packages", "automation-core", "package.json"),
  );
  cpSync(
    path.join(REPO_ROOT, "packages", "automation-core", "src"),
    path.join(cleanRoot, "packages", "automation-core", "src"),
    { recursive: true },
  );
  cpSync(
    ACTION_DIR,
    path.join(cleanRoot, ".github", "actions", "run-automation-core"),
    { recursive: true },
  );
  mkdirSync(path.join(cleanRoot, ".github", "scripts"), { recursive: true });
  cpSync(
    path.join(REPO_ROOT, ".github", "scripts", "merge-action-options.mts"),
    path.join(cleanRoot, ".github", "scripts", "merge-action-options.mts"),
  );
  return cleanRoot;
}

function writeFakeProvisioningBins(
  fakeBin: string,
  npmLogPath: string,
  nodeModulesSrc: string,
  includeClaudeStub = true,
): void {
  mkdirSync(fakeBin, { recursive: true });
  if (includeClaudeStub) {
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
  }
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
} else {
  const binDir = path.join(prefixDir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  for (const binName of ["claude", "codex"]) {
    const target = path.join(binDir, binName);
    fs.writeFileSync(target, "#!/usr/bin/env bash\\necho ok\\n", { mode: 0o755 });
  }
}
`;
  writeFileSync(path.join(fakeBin, "npm"), fakeNpmScript, { mode: 0o755 });
}

test("install-provider-cli.sh honors PROVIDER_NAME from _execute-agent.yml", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-provider-cli-"));
  try {
    const fakeBin = path.join(tmp, "bin");
    const cliCache = path.join(tmp, "cli-cache");
    const npmLog = path.join(tmp, "npm.log");
    const ghPath = path.join(tmp, "github-path.txt");
    writeFakeProvisioningBins(
      fakeBin,
      npmLog,
      path.join(REPO_ROOT, "node_modules"),
      false,
    );

    const scriptPath = path.join(ACTION_DIR, "install-provider-cli.sh");
    const nodeDir = path.dirname(process.execPath);
    const baseEnv = {
      ...process.env,
      PATH: `${fakeBin}:${nodeDir}:/usr/bin:/bin`,
      AUTOMATION_PROVIDER_CLI_CACHE_DIR: cliCache,
      GITHUB_PATH: ghPath,
    };

    const anthropicRes = spawnSync("bash", [scriptPath], {
      encoding: "utf8",
      env: {
        ...baseEnv,
        PROVIDER_NAME: "anthropic",
        HAS_CLAUDE_CREDENTIAL: "true",
      },
    });
    assert.equal(anthropicRes.status, 0, anthropicRes.stderr);

    const codexRes = spawnSync("bash", [scriptPath], {
      encoding: "utf8",
      env: {
        ...baseEnv,
        PROVIDER_NAME: "codex",
        HAS_OPENAI_KEY: "true",
        METERED_API_KEYS_ENABLED: "true",
      },
    });
    assert.equal(codexRes.status, 0, codexRes.stderr);

    const ghPathText = readFileSync(ghPath, "utf8");
    assert.match(ghPathText, /anthropic-latest\/node_modules\/\.bin/u);
    assert.match(ghPathText, /codex-0\.174\.0\/node_modules\/\.bin/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("install-provider-cli.sh links @anthropic-ai/claude-code platform native binary under --ignore-scripts", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-claude-native-"));
  try {
    const fakeBin = path.join(tmp, "bin");
    const cliCache = path.join(tmp, "cli-cache");
    const ghPath = path.join(tmp, "github-path.txt");
    mkdirSync(fakeBin, { recursive: true });
    const osName = process.platform === "darwin" ? "darwin" : "linux";
    const archName = process.arch === "arm64" ? "arm64" : "x64";
    const platformPkg = `@anthropic-ai/claude-code-${osName}-${archName}`;
    const fakeNpm = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const prefixDir = argv[argv.indexOf("--prefix") + 1];
const binDir = path.join(prefixDir, "node_modules", ".bin");
const stubDir = path.join(prefixDir, "node_modules", "@anthropic-ai", "claude-code", "bin");
const nativeDir = path.join(prefixDir, "node_modules", ${JSON.stringify(platformPkg)});
fs.mkdirSync(binDir, { recursive: true });
fs.mkdirSync(stubDir, { recursive: true });
fs.mkdirSync(nativeDir, { recursive: true });
fs.writeFileSync(path.join(stubDir, "claude.exe"), "#!/usr/bin/env bash\\necho stub-not-installed >&2\\nexit 1\\n", { mode: 0o755 });
fs.symlinkSync("../@anthropic-ai/claude-code/bin/claude.exe", path.join(binDir, "claude"));
fs.writeFileSync(path.join(nativeDir, "claude"), "#!/usr/bin/env bash\\necho 2.1.347-native\\n", { mode: 0o755 });
`;
    writeFileSync(path.join(fakeBin, "npm"), fakeNpm, { mode: 0o755 });

    const scriptPath = path.join(ACTION_DIR, "install-provider-cli.sh");
    const nodeDir = path.dirname(process.execPath);
    const res = spawnSync("bash", [scriptPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${nodeDir}:/usr/bin:/bin`,
        AUTOMATION_PROVIDER_CLI_CACHE_DIR: cliCache,
        GITHUB_PATH: ghPath,
        PROVIDER_NAME: "anthropic",
        HAS_CLAUDE_CREDENTIAL: "true",
      },
    });
    assert.equal(res.status, 0, res.stderr);
    const claudeBin = path.join(
      cliCache,
      "anthropic-latest",
      "node_modules",
      ".bin",
      "claude",
    );
    const ver = spawnSync(claudeBin, ["--version"], { encoding: "utf8" });
    assert.equal(ver.status, 0, ver.stderr);
    assert.match(ver.stdout, /2\.1\.347-native/u);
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
    writeFakeProvisioningBins(
      fakeBin,
      npmLog,
      path.join(REPO_ROOT, "node_modules"),
      true,
    );

    const nodeDir = path.dirname(process.execPath);
    const cleanActionDir = path.join(
      cleanRoot,
      ".github",
      "actions",
      "run-automation-core",
    );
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
    const bareRes = spawnSync(
      process.execPath,
      [path.join(cleanActionDir, "cli.ts")],
      {
        cwd: cleanRoot,
        env: { ...invokeEnv, GITHUB_OUTPUT: bareOut },
        encoding: "utf8",
      },
    );
    assert.notEqual(bareRes.status, 0);
    assert.match(bareRes.stderr, /Cannot find (package|module) 'ajv/u);

    const wrappedRes = spawnSync(
      "bash",
      [path.join(cleanActionDir, "run-cli.sh")],
      { cwd: cleanRoot, env: invokeEnv, encoding: "utf8" },
    );
    assert.equal(wrappedRes.status, 0, wrappedRes.stderr);

    const outText = readFileSync(ghOut, "utf8");
    assert.match(outText, /^outcome=success$/mu);
    const structuredMatch = /^structured-output-file=(.+)$/mu.exec(outText);
    assert.ok(structuredMatch?.[1]);
    assert.equal(existsSync(structuredMatch[1]), true);
    assert.deepEqual(JSON.parse(readFileSync(structuredMatch[1], "utf8")), {
      verdict: "pass",
    });

    const cachedRes = spawnSync(
      "bash",
      [path.join(cleanActionDir, "ensure-runtime-deps.sh")],
      { cwd: cleanRoot, env: invokeEnv, encoding: "utf8" },
    );
    assert.equal(cachedRes.status, 0, cachedRes.stderr);
    const npmCalls = readFileSync(npmLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    assert.equal(npmCalls.length, 1);
    assert.match(npmCalls[0] ?? "", /--omit=dev --ignore-scripts/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ensure-runtime-deps.sh checks find -mmin +2 stdout rather than exit status before breaking a lock", () => {
  const src = readFileSync(
    path.join(ACTION_DIR, "ensure-runtime-deps.sh"),
    "utf8",
  );
  assert.match(
    src,
    /\[\[ -n "\$\(find "\$lock_dir" -maxdepth 0 -mmin \+2 2>\/dev\/null\)" \]\]/u,
  );
  assert.doesNotMatch(src, /&& find "\$lock_dir" -maxdepth 0 -mmin \+2/u);
});

test("ensure-runtime-deps.sh returns cached $RUNNER_TEMP deps via .ready fast-path without invoking node", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "auto-ready-fastpath-"));
  try {
    const cleanRoot = createCleanRunnerTree(tmp);
    const depsCache = path.join(tmp, "deps-cache");
    const fakeBin = path.join(tmp, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });

    const lockHashRes = spawnSync(
      "bash",
      [
        "-c",
        `sha256sum "${path.join(cleanRoot, "package-lock.json")}" | awk '{print $1}'`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(lockHashRes.status, 0, lockHashRes.stderr);
    const lockHash = lockHashRes.stdout.trim();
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

    const cleanActionDir = path.join(
      cleanRoot,
      ".github",
      "actions",
      "run-automation-core",
    );
    const res = spawnSync(
      "bash",
      [path.join(cleanActionDir, "ensure-runtime-deps.sh")],
      {
        cwd: cleanRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:/usr/bin:/bin`,
          AUTOMATION_RUNTIME_DEPS_CACHE_DIR: depsCache,
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), readyDir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function provisionWith(
  tmp: string,
  npmScript: readonly string[],
  extraBins: Readonly<Record<string, readonly string[]>> = {},
): { readonly result: string; readonly lockOwner: string | null } {
  const cleanRoot = createCleanRunnerTree(tmp);
  const depsCache = path.join(tmp, "deps-cache");
  const fakeBin = path.join(tmp, "bin");
  const resultFile = path.join(tmp, "result");
  const lockHash = createHash("sha256")
    .update(readFileSync(path.join(cleanRoot, "package-lock.json")))
    .digest("hex");
  const lockPath = path.join(depsCache, `${lockHash}.lock`);
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(resultFile, "");
  for (const [name, lines] of [
    ["sleep", ["exec /usr/bin/env PATH=/usr/bin:/bin sleep 0.05"]],
    ["npm", [...npmScript, "exit 7"]],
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
    [
      path.join(
        cleanRoot,
        ".github/actions/run-automation-core/ensure-runtime-deps.sh",
      ),
    ],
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
  assert.equal(run.status, 7, run.stderr);
  const [lock] = readdirSync(depsCache).filter((f) => f.endsWith(".lock"));
  return {
    result: readFileSync(resultFile, "utf8"),
    lockOwner: lock
      ? readFileSync(path.join(depsCache, lock, "owner"), "utf8")
      : null,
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
    const { result, lockOwner } = provisionWith(
      tmp,
      ['echo installed >>"$RESULT_FILE"'],
      {
        mkdir: [
          '/bin/mkdir "$@" || exit',
          '[[ "$1" == "$lock" && ! -s "$RESULT_FILE" ]] || exit 0',
          'echo lost >"$RESULT_FILE"',
          'rmdir "$lock"',
        ],
      },
    );
    assert.equal(result, "lost\ninstalled\n");
    assert.equal(lockOwner, null);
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
      find: [
        'rm "$lock/owner.old" && echo live >"$lock/owner.live"',
        'echo "$lock"',
      ],
    });
    assert.equal(result, "stale\nkept\ninstalled\n");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
