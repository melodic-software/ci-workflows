"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const installer = path.join(
  __dirname,
  "..",
  "actions",
  "_shared",
  "install-release.sh",
);

function bashPath(value) {
  if (process.platform !== "win32") return value;
  const normalized = path.resolve(value).replaceAll("\\", "/");
  return normalized.replace(
    /^([A-Za-z]):/u,
    (_, drive) => `/${drive.toLowerCase()}`,
  );
}

function bashExecutable() {
  if (process.platform !== "win32") return "bash";
  const candidates = [
    path.join(
      process.env.ProgramFiles || "C:\\Program Files",
      "Git",
      "bin",
      "bash.exe",
    ),
    path.join(
      process.env.LOCALAPPDATA || "",
      "Programs",
      "Git",
      "bin",
      "bash.exe",
    ),
  ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  assert.ok(found, "Git Bash is required to test install-release.sh");
  return found;
}

function sha256(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

function writeExecutable(file, source) {
  fs.writeFileSync(file, source, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "install-release-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runnerTemp = path.join(root, "runner-temp");
  const mocks = path.join(root, "mocks");
  const shadow = path.join(root, "shadow");
  fs.mkdirSync(runnerTemp);
  fs.mkdirSync(mocks);
  fs.mkdirSync(shadow);
  const githubPath = path.join(root, "github-path");
  const curlLog = path.join(root, "curl.log");
  const versionLog = path.join(root, "version.log");
  fs.writeFileSync(githubPath, "");
  writeExecutable(
    path.join(mocks, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\0' "$@" >>"$MOCK_CURL_LOG"
out=''
while (( $# )); do
  if [[ "$1" == '--output' ]]; then out="$2"; shift 2; else shift; fi
done
cp -- "$MOCK_CURL_SOURCE" "$out"
`,
  );
  writeExecutable(
    path.join(shadow, "fixture-tool"),
    "#!/usr/bin/env bash\nexit 91\n",
  );
  return { root, runnerTemp, mocks, shadow, githubPath, curlLog, versionLog };
}

function run(env) {
  return spawnSync(
    bashExecutable(),
    [
      "-c",
      'export PATH="$1:$2$' + '{3:+:$3}:$PATH"; exec bash "$4"',
      "--",
      env.TEST_MOCK_PATH,
      env.TEST_SHADOW_PATH,
      env.TEST_RUNTIME_PATH,
      bashPath(installer),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...env },
    },
  );
}

function baseEnv(state, source) {
  return {
    URL: "https://example.invalid/tool",
    SHA256: sha256(source),
    BIN: "fixture-tool",
    RUNNER_TEMP: bashPath(state.runnerTemp),
    GITHUB_PATH: bashPath(state.githubPath),
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    MOCK_CURL_SOURCE: bashPath(source),
    MOCK_CURL_LOG: bashPath(state.curlLog),
    VERSION_LOG: bashPath(state.versionLog),
    TEST_MOCK_PATH: bashPath(state.mocks),
    TEST_SHADOW_PATH: bashPath(state.shadow),
    TEST_RUNTIME_PATH: "",
  };
}

function toolSource(label) {
  return `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$0" >>"$VERSION_LOG"
printf '${label} %s\\n' "\${1:-}"
`;
}

function curlCalls(state) {
  return fs.readFileSync(state.curlLog, "utf8").split("\0").filter(Boolean);
}

function assertOnlyBinDir(state) {
  assert.deepEqual(
    fs.readdirSync(path.join(state.runnerTemp, "ci-workflows")),
    ["bin"],
  );
}

test("raw installs are bounded, exact-path verified, and idempotent", (t) => {
  const state = fixture(t);
  const source = path.join(state.root, "raw-tool");
  writeExecutable(source, toolSource("raw"));
  const env = baseEnv(state, source);

  const binDir = path.join(state.runnerTemp, "ci-workflows", "bin");
  const firstRun = run(env);
  assert.equal(firstRun.status, 0, firstRun.stderr);
  assert.match(firstRun.stdout, /raw --version/u);

  // An earlier step's GITHUB_PATH entries reach later steps through PATH:
  // https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#adding-a-system-path
  const nextGithubPath = path.join(state.root, "next-github-path");
  fs.writeFileSync(nextGithubPath, "");
  const secondRun = run({
    ...env,
    GITHUB_PATH: bashPath(nextGithubPath),
    TEST_RUNTIME_PATH: bashPath(binDir),
  });
  assert.equal(secondRun.status, 0, secondRun.stderr);
  assert.match(secondRun.stdout, /raw --version/u);

  assert.equal(
    fs.readFileSync(state.githubPath, "utf8"),
    `${bashPath(binDir)}\n`,
  );
  assert.equal(fs.readFileSync(nextGithubPath, "utf8"), "");
  assert.ok(fs.existsSync(path.join(binDir, "fixture-tool")));
  const versionCalls = fs
    .readFileSync(state.versionLog, "utf8")
    .trim()
    .split(/\r?\n/u);
  assert.equal(versionCalls.length, 2);
  assert.ok(
    versionCalls.every((called) =>
      called.endsWith("/ci-workflows/bin/fixture-tool"),
    ),
  );
  assertOnlyBinDir(state);

  const calls = curlCalls(state);
  const first = calls.slice(0, calls.length / 2);
  assert.equal(first[0], "-q");
  assert.ok(!first.includes("--request"));
  for (const expected of [
    "--proto",
    "=https",
    "--proto-redir",
    "--connect-timeout",
    "--max-time",
    "--retry",
    // curl's --retry skips connection errors such as exit 56 without this flag:
    // https://curl.se/docs/manpage.html#--retry-all-errors
    "--retry-all-errors",
    "--retry-max-time",
  ])
    assert.ok(first.includes(expected), `missing curl argument ${expected}`);
  // --retry-delay disables curl's exponential backoff:
  // https://curl.se/docs/manpage.html#--retry
  assert.ok(!first.includes("--retry-delay"));
});

test("checksummed tar members support stripping before installation", (t) => {
  const state = fixture(t);
  const tree = path.join(state.root, "tree");
  fs.mkdirSync(path.join(tree, "package"), { recursive: true });
  writeExecutable(
    path.join(tree, "package", "fixture-tool"),
    toolSource("tar"),
  );
  const archive = path.join(state.root, "tool.tar.gz");
  const packed = spawnSync(
    bashExecutable(),
    [
      "-c",
      'tar -czf "$1" -C "$2" package/fixture-tool',
      "--",
      bashPath(archive),
      bashPath(tree),
    ],
    { encoding: "utf8" },
  );
  assert.equal(packed.status, 0, packed.stderr);

  const result = run({
    ...baseEnv(state, archive),
    ARCHIVE_MEMBER: "package/fixture-tool",
    STRIP_COMPONENTS: "1",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /tar --version/u);
  assertOnlyBinDir(state);
});

test("a checksum failure stops before extraction or installation", (t) => {
  const state = fixture(t);
  const source = path.join(state.root, "not-an-archive");
  fs.writeFileSync(source, "corrupt");
  const result = run({
    ...baseEnv(state, source),
    SHA256: "0".repeat(64),
    ARCHIVE_MEMBER: "fixture-tool",
  });
  assert.notEqual(result.status, 0);
  assert.ok(
    !fs.existsSync(
      path.join(state.runnerTemp, "ci-workflows", "bin", "fixture-tool"),
    ),
  );
  assertOnlyBinDir(state);
});

test("unsupported runners fail before network access", (t) => {
  const state = fixture(t);
  const source = path.join(state.root, "raw-tool");
  writeExecutable(source, toolSource("raw"));

  const result = run({
    ...baseEnv(state, source),
    RUNNER_OS: "macOS",
  });

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /only GitHub Actions Linux X64, Linux ARM64, and Windows X64 runners/u,
  );
  assert.ok(!fs.existsSync(state.curlLog));

  const badArch = run({
    ...baseEnv(state, source),
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "ARM",
  });
  assert.notEqual(badArch.status, 0);
  assert.match(
    badArch.stderr,
    /only GitHub Actions Linux X64, Linux ARM64, and Windows X64 runners/u,
  );
  assert.ok(!fs.existsSync(state.curlLog));
});

test("Linux ARM64 selects URL_ARM64, SHA256_ARM64, and ARCHIVE_MEMBER_ARM64 when provided", (t) => {
  const state = fixture(t);
  const tree = path.join(state.root, "arm64-tree");
  fs.mkdirSync(path.join(tree, "tool-aarch64"), { recursive: true });
  writeExecutable(
    path.join(tree, "tool-aarch64", "fixture-tool"),
    toolSource("arm64-tar"),
  );
  const archive = path.join(state.root, "tool-arm64.tar.gz");
  const packed = spawnSync(
    bashExecutable(),
    [
      "-c",
      'tar -czf "$1" -C "$2" tool-aarch64/fixture-tool',
      "--",
      bashPath(archive),
      bashPath(tree),
    ],
    { encoding: "utf8" },
  );
  assert.equal(packed.status, 0, packed.stderr);

  const result = run({
    ...baseEnv(state, archive),
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "ARM64",
    URL: "https://example.invalid/tool-x86_64.tar.gz",
    SHA256: "a".repeat(64),
    ARCHIVE_MEMBER: "tool-x86_64/fixture-tool",
    URL_ARM64: "https://example.invalid/tool-aarch64.tar.gz",
    SHA256_ARM64: sha256(archive),
    ARCHIVE_MEMBER_ARM64: "tool-aarch64/fixture-tool",
    STRIP_COMPONENTS: "1",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /arm64-tar --version/u);
  assert.ok(
    curlCalls(state).includes("https://example.invalid/tool-aarch64.tar.gz"),
  );
  assertOnlyBinDir(state);
});

test("Linux ARM64 rejects partial URL_ARM64/SHA256_ARM64 pair before network access", (t) => {
  const state = fixture(t);
  const source = path.join(state.root, "raw-tool");
  writeExecutable(source, toolSource("raw"));
  const result = run({
    ...baseEnv(state, source),
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "ARM64",
    URL_ARM64: "https://example.invalid/tool-arm64",
  });
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /URL_ARM64 and SHA256_ARM64 must be set together/u,
  );
  assert.ok(!fs.existsSync(state.curlLog));
});

test("Windows X64 raw installs convert bin_dir via cygpath -w into GITHUB_PATH", (t) => {
  const state = fixture(t);
  const source = path.join(state.root, "fixture-tool.exe");
  writeExecutable(source, toolSource("win-raw"));
  writeExecutable(
    path.join(state.mocks, "cygpath"),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "-w" ]]; then
  printf 'C:\\\\win-path\\\\%s\\n' "$(basename "$2")"
else
  printf '%s\\n' "$1"
fi
`,
  );

  const result = run({
    ...baseEnv(state, source),
    RUNNER_OS: "Windows",
    BIN: "fixture-tool.exe",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /win-raw --version/u);
  assert.equal(
    fs.readFileSync(state.githubPath, "utf8"),
    "C:\\win-path\\bin\n",
  );
  assertOnlyBinDir(state);
});

test("checksummed .zip archive members extract safely on Windows X64", (t) => {
  const state = fixture(t);
  const memberFile = path.join(state.root, "fixture-tool.exe");
  writeExecutable(memberFile, toolSource("zip"));
  const archive = path.join(state.root, "tool.zip");
  const packed = spawnSync(
    "python3",
    [
      "-c",
      'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n  z.write(sys.argv[2], arcname="fixture-tool.exe")',
      archive,
      memberFile,
    ],
    { encoding: "utf8" },
  );
  assert.equal(packed.status, 0, packed.stderr);

  const result = run({
    ...baseEnv(state, archive),
    URL: "https://example.invalid/tool_windows_x64.zip",
    RUNNER_OS: "Windows",
    BIN: "fixture-tool.exe",
    ARCHIVE_MEMBER: "fixture-tool.exe",
    VERSION_CMD: "version",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /zip version/u);
  assertOnlyBinDir(state);
});

test("Windows PowerShell Expand-Archive fallback passes a .zip-suffixed archive path", (t) => {
  const state = fixture(t);
  const memberFile = path.join(state.root, "fixture-tool.exe");
  writeExecutable(memberFile, toolSource("ps-zip"));
  const archive = path.join(state.root, "tool.zip");
  const packed = spawnSync(
    "python3",
    [
      "-c",
      'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n  z.write(sys.argv[2], arcname="fixture-tool.exe")',
      archive,
      memberFile,
    ],
    { encoding: "utf8" },
  );
  assert.equal(packed.status, 0, packed.stderr);

  const minimalBin = path.join(state.root, "minimal-bin");
  fs.mkdirSync(minimalBin);
  for (const tool of [
    "bash",
    "cat",
    "cp",
    "grep",
    "install",
    "mkdir",
    "mktemp",
    "rm",
    "sha256sum",
  ]) {
    const resolved = spawnSync("bash", ["-c", `command -v "${tool}"`], {
      encoding: "utf8",
    }).stdout.trim();
    assert.ok(resolved, `host tool ${tool} must exist`);
    fs.symlinkSync(resolved, path.join(minimalBin, tool));
  }

  const psLog = path.join(state.root, "powershell.log");
  writeExecutable(
    path.join(state.mocks, "cygpath"),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == "-w" ]]; then
  printf '%s\\n' "$2"
else
  printf '%s\\n' "$1"
fi
`,
  );
  writeExecutable(
    path.join(state.mocks, "powershell.exe"),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >"$MOCK_PS_LOG"
cmd="\${!#}"
re="-LiteralPath '([^']+)' -DestinationPath '([^']+)'"
if [[ "$cmd" =~ $re ]]; then
  src_zip="\${BASH_REMATCH[1]}"
  dest_dir="\${BASH_REMATCH[2]}"
  if [[ "$src_zip" != *.zip ]]; then
    echo "NotSupportedArchiveFileExtension: $src_zip" >&2
    exit 1
  fi
  cp -- "$MOCK_ZIP_MEMBER" "$dest_dir/fixture-tool.exe"
else
  echo "unexpected powershell command: $cmd" >&2
  exit 1
fi
`,
  );

  const result = spawnSync(bashExecutable(), [bashPath(installer)], {
    encoding: "utf8",
    env: {
      ...baseEnv(state, archive),
      PATH: `${bashPath(state.mocks)}:${bashPath(minimalBin)}`,
      URL: "https://example.invalid/tool_windows_x64.zip",
      RUNNER_OS: "Windows",
      BIN: "fixture-tool.exe",
      ARCHIVE_MEMBER: "fixture-tool.exe",
      VERSION_CMD: "version",
      MOCK_PS_LOG: bashPath(psLog),
      MOCK_ZIP_MEMBER: bashPath(memberFile),
    },
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /ps-zip version/u);
  assert.match(
    fs.readFileSync(psLog, "utf8"),
    /Expand-Archive -LiteralPath '[^']+\/asset\.zip' -DestinationPath '/u,
  );
  assertOnlyBinDir(state);
});

test("shfmt and gitleaks actions wire Windows X64 SHA-256 parity and install-only", () => {
  const actionsRoot = path.join(__dirname, "..", "actions");
  const shfmtYml = fs.readFileSync(
    path.join(actionsRoot, "shfmt", "action.yml"),
    "utf8",
  );
  assert.match(
    shfmtYml,
    /13629ce28442ca80b6b5a819f7574ab39e1c28c6e26734ca816c9714e04851df/u,
  );
  assert.match(shfmtYml, /windows_amd64\.exe/u);

  const gitleaksYml = fs.readFileSync(
    path.join(actionsRoot, "gitleaks", "action.yml"),
    "utf8",
  );
  assert.match(
    gitleaksYml,
    /d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e/u,
  );
  assert.match(gitleaksYml, /windows_x64\.zip/u);
  assert.match(gitleaksYml, /^ {2}install-only:/mu);
  assert.match(gitleaksYml, /inputs\.install-only != 'true'/u);
});

test("ASSET_CACHE_DIR reuses a verified download and skips curl on hit", (t) => {
  const state = fixture(t);
  const source = path.join(state.root, "raw-tool");
  writeExecutable(source, toolSource("cached"));
  const cacheDir = path.join(state.root, "asset-cache");
  const env = {
    ...baseEnv(state, source),
    ASSET_CACHE_DIR: bashPath(cacheDir),
  };

  const miss = run(env);
  assert.equal(miss.status, 0, miss.stderr);
  assert.ok(fs.existsSync(path.join(cacheDir, "asset")));
  const missCalls = curlCalls(state);
  assert.ok(missCalls.length > 0, "cache miss must download once");

  fs.writeFileSync(state.curlLog, "");
  const nextGithubPath = path.join(state.root, "cache-hit-github-path");
  fs.writeFileSync(nextGithubPath, "");
  const hit = run({
    ...env,
    GITHUB_PATH: bashPath(nextGithubPath),
    TEST_RUNTIME_PATH: bashPath(
      path.join(state.runnerTemp, "ci-workflows", "bin"),
    ),
  });
  assert.equal(hit.status, 0, hit.stderr);
  assert.match(hit.stdout, /cached --version/u);
  assert.equal(
    fs.readFileSync(state.curlLog, "utf8"),
    "",
    "cache hit must not invoke curl",
  );
});
