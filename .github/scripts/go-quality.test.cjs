"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const root = path.join(__dirname, "..", "..");
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), "utf8");
const workflow = read(".github/workflows/pr-run-checks-go.yml");
const parsedWorkflow = parseWorkflow(workflow);
const ciWorkflow = read(".github/workflows/pr-require-checks.yml");
const windowsFixtureTest = read("fixtures/go/windows-race/windows_race_test.go");
const linuxValidateScript = read(".github/actions/validate-go-paths/validate-paths.sh");
const windowsValidateScript = read(".github/actions/validate-go-paths/validate-paths.ps1");
const linuxInstallScript = read(".github/actions/install-golangci-lint/install-linux.sh");
const linuxRunGolangci = read(".github/actions/run-go-checks/run-golangci.sh");
const gofmtScript = read(".github/actions/run-go-checks/check-gofmt.sh");
const modTidyScript = read(".github/actions/run-go-checks/check-mod-tidy.sh");
const windowsRaceScript = read(".github/actions/run-go-checks/verify-windows-race.ps1");
const govulnAction = read(".github/actions/run-govulncheck/action.yml");
const parsedGovulnAction = parseWorkflow(govulnAction);
const golangciAction = parseWorkflow(read(".github/actions/install-golangci-lint/action.yml"));
const govulnInstallScript = read(".github/actions/run-govulncheck/install.sh");
const govulnScanScript = read(".github/actions/run-govulncheck/scan.sh");
const guard = read(".github/actions/govulncheck/sarif-guard.sh");
const combinedGoSurface = [
  workflow,
  linuxValidateScript,
  windowsValidateScript,
  linuxInstallScript,
  linuxRunGolangci,
  gofmtScript,
  modTidyScript,
  windowsRaceScript,
  govulnAction,
  govulnInstallScript,
  govulnScanScript,
  guard,
].join("\n");

const trackedFiles = () =>
  execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((file) => file !== "" && fs.existsSync(path.join(root, file)));

function occurrences(source, pattern) {
  return [...source.matchAll(pattern)].length;
}

test("Go quality exposes only the consumer-owned path contract", () => {
  assert.match(workflow, /^on:\n {2}workflow_call:/mu);
  assert.doesNotMatch(workflow, /^ {2}(push|pull_request|schedule|workflow_dispatch):/mu);
  assert.match(workflow, /^permissions:\n {2}contents: read$/mu);
  assert.match(
    workflow,
    /^ {6}config:\n {8}description:[^\n]+\n {8}required: true\n {8}type: string$/mu,
  );
  assert.match(workflow, /^ {6}working-directory:[\s\S]*?default: '\.'/mu);
  assert.match(workflow, /^ {6}go-version-file:[\s\S]*?default: go\.mod/mu);
  assert.deepEqual(
    Object.keys(parsedWorkflow.on.workflow_call.inputs),
    ["config", "working-directory", "go-version-file"],
    "pr-run-checks-go.yml: on.workflow_call.inputs changed. Fix: restore the inputs, or make the change in the order that `Contract revision lockstep` in standards components/runner-policy/README.md gives, then update this list. Updating only this list is not a fix.",
  );
});

test("the analyzers are immutable verified binaries", () => {
  assert.match(workflow, /^ {2}check-linux:[\s\S]*?runs-on: \$\{\{ vars\.RUNNER_ROLE_BUILD/mu);
  assert.match(workflow, /^ {2}check-windows:[\s\S]*?runs-on: windows-2025/mu);
  assert.equal(occurrences(workflow, /timeout-minutes: 30/gu), 3);

  const setupGoShas = [
    ...workflow.matchAll(/actions\/setup-go@([0-9a-f]{40}) # v\d+\.\d+\.\d+/gu),
  ].map((match) => match[1]);
  assert.equal(setupGoShas.length, 3);
  assert.equal(new Set(setupGoShas).size, 1, "all actions/setup-go pins must share the same SHA");
  const { sha256, "sha256-arm64": sha256Arm64 } = golangciAction.inputs;
  assert.match(sha256.default, /^[0-9a-f]{64}$/u);
  assert.match(sha256Arm64.default, /^[0-9a-f]{64}$/u);
  assert.notEqual(sha256.default, sha256Arm64.default);
  assert.match(linuxInstallScript, /golangci-lint-\$\{version\}-linux-amd64\.tar\.gz/u);
  assert.match(linuxInstallScript, /_shared\/install-release\.sh/u);
  assert.match(linuxInstallScript, /SHA256="\$GOLANGCI_LINT_SHA256"/u);
  assert.equal(occurrences(combinedGoSurface, /version --short/gu), 1);
  assert.equal(occurrences(combinedGoSurface, /config verify --config/gu), 1);
  assert.equal(occurrences(combinedGoSurface, /--issues-exit-code=42/gu), 1);
  assert.equal(occurrences(combinedGoSurface, /--max-issues-per-linter=0/gu), 1);
  assert.equal(occurrences(combinedGoSurface, /--max-same-issues=0/gu), 1);
  assert.doesNotMatch(combinedGoSurface, /\bstaticcheck\b/iu);
  assert.doesNotMatch(workflow, /@(?:main|master|v\d+)\b/u);
  const nonBlockingLines = workflow
    .split("\n")
    .flatMap((line, index) => (line.includes("continue-on-error") ? [index + 1] : []));
  assert.deepEqual(
    nonBlockingLines,
    [],
    `pr-run-checks-go.yml: continue-on-error on line ${nonBlockingLines.join(", ")}. Every Go check must block. Fix: remove continue-on-error and repair the step that fails. Setting it to false or relaxing this test is not a fix.`,
  );
});

test("both path validators accept regular files and refuse a linked one", () => {
  const directory = makeTemporaryDirectory("validate-go-paths-");
  for (const name of ["go.mod", ".golangci.yml", ".go-version"]) {
    fs.writeFileSync(path.join(directory, name), "");
  }
  fs.symlinkSync(".golangci.yml", path.join(directory, "linked.yml"));
  const actionDirectory = path.join(root, ".github/actions/validate-go-paths");
  const passes = (command, config) =>
    spawnSync(command[0], command.slice(1), {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        CONFIG: config,
        GO_VERSION_FILE: ".go-version",
        WORKING_DIRECTORY: ".",
      },
    }).status === 0;
  const linux = ["bash", path.join(actionDirectory, "validate-paths.sh")];
  const windows = ["pwsh", "-NoProfile", "-File", path.join(actionDirectory, "validate-paths.ps1")];
  assert.deepEqual(
    [linux, windows].map((command) => [
      passes(command, ".golangci.yml"),
      passes(command, "linked.yml"),
    ]),
    [
      [true, false],
      [true, false],
    ],
  );
});

test("approved native tests and module hygiene stay blocking", () => {
  assert.match(gofmtScript, /gofmt -l/u);
  assert.match(modTidyScript, /go\.sum must be a regular reviewed file when present/u);
  assert.match(modTidyScript, /GOWORK=off go mod tidy -diff/u);
  assert.match(modTidyScript, /go mod tidy -diff execution failed with status \$status/u);
  assert.doesNotMatch(combinedGoSurface, /-modfile="\$alternate_mod"/u);
  assert.match(workflow, /go mod verify/u);
  assert.equal(occurrences(workflow, /go test -race -count=1 -timeout=10m \.\/\.\.\./gu), 2);
  assert.match(windowsRaceScript, /--print-file-name libsynchronization\.a/u);
  assert.match(workflow, /CC: gcc/u);
  assert.match(workflow, /CGO_ENABLED: '1'/u);
  assert.doesNotMatch(workflow, /go test -count=1/u);
});

function checkFormatWithStub(fileName, gofmtScript) {
  const directory = makeTemporaryDirectory("check-gofmt-");
  const stubs = makeTemporaryDirectory("check-gofmt-stubs-");
  execFileSync("git", ["init", "-q"], { cwd: directory });
  fs.writeFileSync(path.join(directory, fileName), "package main\n");
  execFileSync("git", ["add", "."], { cwd: directory });
  fs.writeFileSync(path.join(stubs, "gofmt"), `#!/usr/bin/env bash\nshift\n${gofmtScript}\n`, {
    mode: 0o755,
  });
  return spawnSync("bash", [path.join(root, ".github/actions/run-go-checks/check-gofmt.sh")], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, PATH: `${stubs}${path.delimiter}${process.env.PATH}` },
  });
}

test("a gofmt finding is one annotation that names the file and the fix", () => {
  const { status, stdout } = checkFormatWithStub(
    "100%\n::error::spoofed.go",
    'printf "%s\\n" "$@"',
  );
  assert.equal(status, 1);
  assert.match(
    stdout,
    /^::error::gofmt would change .* Fix: run 'gofmt -w <file>' .*%0A100%25%0A::error::spoofed\.go\n$/u,
  );
});

test("a file name in gofmt's own error cannot run a workflow command", () => {
  const { status, stdout, stderr } = checkFormatWithStub(
    "a\n::error::spoofed.go",
    'printf "%s:1:8: expected IDENT\\n" "$@" >&2\nexit 2',
  );
  assert.equal(status, 2);
  assert.equal(stderr, "");
  assert.match(
    stdout,
    /^::stop-commands::([0-9a-f]{32})\na\n::error::spoofed\.go:1:8: expected IDENT\n::\1::\n::error::gofmt ended with exit code 2, .* Fix: .* Not a fix: .*\n$/u,
  );
});

test("this exact workflow head is behaviorally dogfooded on native Windows", () => {
  assert.match(
    ciWorkflow,
    /^ {2}pr-run-checks-go:[\s\S]*?uses: \$\/\.github\/workflows\/pr-run-checks-go\.yml[\s\S]*?working-directory: fixtures\/go\/windows-race/mu,
  );
  assert.match(ciWorkflow, /^ {4}needs: \[[^\n]*pr-run-checks-go[^\n]*\]$/mu);
  assert.match(ciWorkflow, /^ {10}results: \$\{\{ toJSON\(needs\) \}\}$/mu);
  assert.match(windowsFixtureTest, /^\/\/go:build windows$/mu);
  assert.match(windowsFixtureTest, /if !raceDetectorEnabled/u);
});

test("govulncheck is authenticated, bounded, structured, and separate", () => {
  assert.match(workflow, /^ {2}govulncheck:/mu);
  assert.match(parsedGovulnAction.inputs["module-sum"].default, /^h1:[A-Za-z0-9+/]{43}=$/u);
  assert.match(govulnAction, /GOPROXY: https:\/\/proxy\.golang\.org/u);
  assert.match(govulnAction, /GOSUMDB: sum\.golang\.org/u);
  assert.match(govulnInstallScript, /go mod download -json/u);
  assert.match(govulnInstallScript, /go install "\$\{module\}\/cmd\/govulncheck@\$\{version\}"/u);
  assert.match(govulnInstallScript, /go version -m "\$binary"/u);
  assert.match(govulnScanScript, /timeout --signal=TERM --kill-after=30s 10m/u);
  assert.match(govulnScanScript, /-db=https:\/\/vuln\.go\.dev -format=json \.\/\.\.\./u);
});

test("golangci-lint checks the Linux and the Windows files in the Linux job", () => {
  const { jobs } = parsedWorkflow;
  const lintSteps = (job) => jobs[job].steps.filter((step) => step.with?.mode === "golangci-lint");
  const [native, windows] = lintSteps("check-linux");
  assert.deepEqual(windows.with, { ...native.with, goos: "windows" });
  assert.deepEqual(lintSteps("check-windows"), []);

  const lintAction = parseWorkflow(
    read(".github/actions/run-go-checks/action.yml"),
  ).runs.steps.find((step) => step.run.includes("run-golangci.sh"));
  assert.equal(lintAction.env.GOOS, `\${{ inputs.goos }}`);
});

const goVersionOwners = new Set([
  ".github/actions/install-golangci-lint/action.yml",
  ".github/actions/run-govulncheck/action.yml",
]);
const goToolName = /golangci|govulncheck|golang\.org\/x\/vuln/iu;
const semver = /(?<![\d.])v?(\d+\.\d+\.\d+)(?![\d.])/u.source;
const versionNearTool = new RegExp(`(?:${goToolName.source})[^\\n]{0,80}?${semver}`, "giu");
const versionAssignment = new RegExp(`version["']?\\s*[:=]\\s*["']?${semver}`, "giu");

function versionsIn(file, source) {
  const patterns = goToolName.test(file) ? [versionNearTool, versionAssignment] : [versionNearTool];
  return patterns.flatMap((pattern) =>
    [...source.matchAll(pattern)].map(([, version]) => `${file} (${version})`),
  );
}

function pinInputsIn(file, source) {
  if (!/^\.github\/(?:actions|workflows)\/.+\.ya?ml$/u.test(file)) return [];
  const { jobs = {}, runs = {} } = parseWorkflow(source);
  return [...Object.values(jobs), runs]
    .flatMap(({ steps = [] }) => steps)
    .filter(({ uses = "" }) => /\/(?:install-golangci-lint|run-govulncheck)(?:@|$)/u.test(uses))
    .flatMap((step) =>
      ["version", "sha256", "sha256-arm64", "module-sum"]
        .filter((input) => input in (step.with ?? {}))
        .map((input) => `${file} (${input}: ${step.with[input]})`),
    );
}

const secondGoPinsIn = (file, source) =>
  goVersionOwners.has(file) || /\.test\.[^/]+$/u.test(file)
    ? []
    : [...versionsIn(file, source), ...pinInputsIn(file, source)];

test("Go tool versions are pinned only by their install actions", () => {
  const secondPins = trackedFiles().flatMap((file) => secondGoPinsIn(file, read(file)));
  assert.deepEqual(
    secondPins,
    [],
    `A second Go tool pin: ${secondPins.join(", ")}. Fix: delete it, so that the default in install-golangci-lint/action.yml or run-govulncheck/action.yml applies. Writing the same value in both places or adding the file to this test is not a fix.`,
  );
});

for (const [file, added, expected] of [
  [
    ".github/workflows/pr-run-checks-go.yml",
    [
      "uses: $/.github/actions/install-golangci-lint",
      "uses: $/.github/actions/install-golangci-lint\n        with:\n          version: 2.15.0\n          sha256: 9bb2",
    ],
    ["version: 2.15.0", "sha256: 9bb2"],
  ],
  [
    ".github/workflows/pr-run-checks-go.yml",
    [
      "uses: $/.github/actions/run-govulncheck\n        with:",
      "uses: $/.github/actions/run-govulncheck\n        with:\n          version: 1.10.0\n          module-sum: h1:4MQB",
    ],
    ["version: 1.10.0", "module-sum: h1:4MQB"],
  ],
  [
    ".github/workflows/pr-run-checks-go.yml",
    ["permissions:", "env:\n  GOLANGCI_LINT_VERSION: 2.15.0\npermissions:"],
    ["2.15.0"],
  ],
  [
    ".github/actions/check-static-analysis/install-golangci.sh",
    [
      "shopt -s inherit_errexit",
      "go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.15.0",
    ],
    ["2.15.0"],
  ],
  [
    ".github/actions/check-static-analysis/install-golangci.sh",
    ["shopt -s inherit_errexit", 'version="2.15.0"'],
    ["2.15.0"],
  ],
]) {
  test(`a second Go tool pin in ${path.basename(file)} is found: ${expected.join(", ")}`, () => {
    const source = read(file);
    assert.ok(source.includes(added[0]));
    assert.deepEqual(
      secondGoPinsIn(file, source.replace(...added)),
      expected.map((pin) => `${file} (${pin})`),
    );
  });
}

test("Windows validation, golangci-lint install, and govulncheck guard delegate to composite actions", () => {
  const windowsSteps = parsedWorkflow.jobs["check-windows"].steps;
  const validateStep = windowsSteps.find((step) => step.name === "Validate caller paths");
  assert.equal(validateStep?.uses, "$/.github/actions/validate-go-paths");
  const installStep = parsedWorkflow.jobs["check-linux"].steps.find(
    (step) => step.id === "install-golangci",
  );
  assert.equal(installStep?.uses, "$/.github/actions/install-golangci-lint");

  const govulnSteps = parsedWorkflow.jobs.govulncheck.steps;
  const classifyStep = govulnSteps.find((step) => step.name === "Classify govulncheck result");
  assert.equal(classifyStep?.uses, "$/.github/actions/govulncheck");
  assert.equal(classifyStep?.with?.["exit-code"], `\${{ steps.govulncheck.outputs.exit-code }}`);
  assert.equal(classifyStep?.with?.sarif, `\${{ steps.govulncheck.outputs.sarif }}`);
  assert.equal(classifyStep?.with?.version, `\${{ steps.govulncheck.outputs.version }}`);
  assert.match(guard, /^#!\/usr\/bin\/env bash$/mu);
});
