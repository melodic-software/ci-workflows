"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const root = path.join(__dirname, "..", "..");
const read = (relativePath) =>
  fs.readFileSync(path.join(root, relativePath), "utf8");
const workflow = read(".github/workflows/pr-run-checks-go.yml");
const ciWorkflow = read(".github/workflows/pr-require-checks.yml");
const windowsFixtureTest = read(
  "fixtures/go/windows-race/windows_race_test.go",
);
const linuxValidateScript = read(
  ".github/actions/validate-go-paths/validate-paths.sh",
);
const windowsValidateScript = read(
  ".github/actions/validate-go-paths/validate-paths.ps1",
);
const linuxInstallScript = read(
  ".github/actions/install-golangci-lint/install-linux.sh",
);
const windowsInstallScript = read(
  ".github/actions/install-golangci-lint/install-windows.ps1",
);
const linuxRunGolangci = read(".github/actions/run-go-checks/run-golangci.sh");
const windowsRunGolangci = read(
  ".github/actions/run-go-checks/run-golangci.ps1",
);
const gofmtScript = read(".github/actions/run-go-checks/check-gofmt.sh");
const modTidyScript = read(".github/actions/run-go-checks/check-mod-tidy.sh");
const windowsRaceScript = read(
  ".github/actions/run-go-checks/verify-windows-race.ps1",
);
const govulnAction = read(".github/actions/run-govulncheck/action.yml");
const govulnInstallScript = read(".github/actions/run-govulncheck/install.sh");
const govulnScanScript = read(".github/actions/run-govulncheck/scan.sh");
const guard = read(".github/actions/govulncheck/sarif-guard.sh");
const combinedGoSurface = [
  workflow,
  linuxValidateScript,
  windowsValidateScript,
  linuxInstallScript,
  windowsInstallScript,
  linuxRunGolangci,
  windowsRunGolangci,
  gofmtScript,
  modTidyScript,
  windowsRaceScript,
  govulnAction,
  govulnInstallScript,
  govulnScanScript,
  guard,
].join("\n");

function occurrences(source, pattern) {
  return [...source.matchAll(pattern)].length;
}

test("Go quality exposes only the consumer-owned path contract", () => {
  assert.match(workflow, /^on:\n {2}workflow_call:/mu);
  assert.doesNotMatch(
    workflow,
    /^ {2}(push|pull_request|schedule|workflow_dispatch):/mu,
  );
  assert.match(workflow, /^permissions:\n {2}contents: read$/mu);
  assert.match(
    workflow,
    /^ {6}config:\n {8}description:[^\n]+\n {8}required: true\n {8}type: string$/mu,
  );
  assert.match(workflow, /^ {6}working-directory:[\s\S]*?default: '\.'/mu);
  assert.match(workflow, /^ {6}go-version-file:[\s\S]*?default: go\.mod/mu);
  assert.doesNotMatch(
    workflow,
    /^ {6}(runner|go-version|golangci-version|govulncheck-version|fail-on-findings):/mu,
  );
});

test("native Linux and Windows analyzer lanes use immutable verified binaries", () => {
  assert.match(workflow, /^ {2}check-linux:[\s\S]*?runs-on: ubuntu-24\.04/mu);
  assert.match(workflow, /^ {2}check-windows:[\s\S]*?runs-on: windows-2025/mu);
  assert.equal(occurrences(workflow, /timeout-minutes: 30/gu), 3);

  const setupGoShas = [
    ...workflow.matchAll(/actions\/setup-go@([0-9a-f]{40}) # v\d+\.\d+\.\d+/gu),
  ].map((match) => match[1]);
  assert.equal(setupGoShas.length, 3);
  assert.equal(
    new Set(setupGoShas).size,
    1,
    "all actions/setup-go pins must share the same SHA",
  );
  const golangciVersions = [
    ...workflow.matchAll(/^ {6}GOLANGCI_LINT_VERSION: (\S+)$/gmu),
  ].map((match) => match[1]);
  assert.equal(golangciVersions.length, 2);
  assert.match(golangciVersions[0], /^\d+\.\d+\.\d+$/u);
  assert.equal(golangciVersions[1], golangciVersions[0]);
  const golangciSums = [
    ...workflow.matchAll(/^ {6}GOLANGCI_LINT_SHA256: (\S+)$/gmu),
  ].map((match) => match[1]);
  assert.equal(golangciSums.length, 2);
  for (const sum of golangciSums) assert.match(sum, /^[0-9a-f]{64}$/u);
  assert.notEqual(golangciSums[0], golangciSums[1]);
  assert.match(
    linuxInstallScript,
    /golangci-lint-\$\{version\}-linux-amd64\.tar\.gz/u,
  );
  assert.match(
    windowsInstallScript,
    /golangci-lint-\$version-windows-amd64\.zip/u,
  );
  assert.match(linuxInstallScript, /_shared\/install-release\.sh/u);
  assert.match(linuxInstallScript, /SHA256="\$GOLANGCI_LINT_SHA256"/u);
  assert.match(windowsInstallScript, /Get-FileHash[^\n]+SHA256/u);
  assert.equal(occurrences(combinedGoSurface, /version --short/gu), 2);
  assert.equal(occurrences(combinedGoSurface, /config verify --config/gu), 2);
  assert.equal(occurrences(combinedGoSurface, /--issues-exit-code=42/gu), 2);
  assert.equal(
    occurrences(combinedGoSurface, /--max-issues-per-linter=0/gu),
    2,
  );
  assert.equal(occurrences(combinedGoSurface, /--max-same-issues=0/gu), 2);
  assert.doesNotMatch(combinedGoSurface, /\bstaticcheck\b/iu);
  assert.doesNotMatch(workflow, /@(?:main|master|v\d+)\b/u);
  assert.equal(
    occurrences(workflow, /continue-on-error/gu),
    1,
    "only the comment lint may continue on error",
  );
});

test("comment-lint: false skips the comment lint, which runs before the change's code and fails the job last", () => {
  const linux = parseWorkflow(workflow).jobs["check-linux"].steps;
  const index = linux.findIndex((step) => step?.id === "comment_lint");
  assert.ok(index !== -1, "check-linux has no `comment_lint` step");
  const lint = linux[index];
  assert.match(
    String(lint.if ?? ""),
    /\binputs\.comment-lint\b/u,
    "the comment_lint step does not skip on `comment-lint: false`",
  );
  assert.equal(String(lint["continue-on-error"]), "true");
  assert.deepEqual(
    linux.slice(0, index).map((step) => step.name),
    ["Check out", "Validate caller paths"],
    "the comment_lint step must run before any step that runs the change's code while the fetch step holds the token",
  );
  const last = linux.at(-1);
  assert.equal(
    last.if,
    `\${{ !cancelled() && steps.comment_lint.outcome == 'failure' }}`,
    "the last check-linux step must fail the job on a comment-lint failure",
  );
  assert.match(last.run, /^ *exit 1$/mu);
});

test("approved native tests and module hygiene stay blocking", () => {
  assert.match(gofmtScript, /gofmt -l/u);
  assert.match(
    modTidyScript,
    /go\.sum must be a regular reviewed file when present/u,
  );
  assert.match(modTidyScript, /GOWORK=off go mod tidy -diff/u);
  assert.match(
    modTidyScript,
    /go mod tidy -diff execution failed with status \$status/u,
  );
  assert.doesNotMatch(combinedGoSurface, /-modfile="\$alternate_mod"/u);
  assert.match(workflow, /go mod verify/u);
  assert.equal(
    occurrences(workflow, /go test -race -count=1 -timeout=10m \.\/\.\.\./gu),
    2,
  );
  assert.match(windowsRaceScript, /--print-file-name libsynchronization\.a/u);
  assert.match(workflow, /CC: gcc/u);
  assert.match(workflow, /CGO_ENABLED: '1'/u);
  assert.doesNotMatch(workflow, /go test -count=1/u);
});

test("this exact workflow head is behaviorally dogfooded on native Windows", () => {
  assert.match(
    ciWorkflow,
    /^ {2}pr-run-checks-go:[\s\S]*?uses: \$\/\.github\/workflows\/pr-run-checks-go\.yml[\s\S]*?working-directory: fixtures\/go\/windows-race/mu,
  );
  assert.match(ciWorkflow, /^ {4}needs: \[[^\n]*pr-run-checks-go[^\n]*\]$/mu);
  assert.match(
    ciWorkflow,
    /^ {10}results: [^\n]*\$\{\{ needs\.pr-run-checks-go\.result \}\}[^\n]*$/mu,
  );
  assert.match(windowsFixtureTest, /^\/\/go:build windows$/mu);
  assert.match(windowsFixtureTest, /if !raceDetectorEnabled/u);
});

test("govulncheck is authenticated, bounded, structured, and separate", () => {
  assert.match(workflow, /^ {2}govulncheck:/mu);
  assert.match(workflow, /GOVULNCHECK_VERSION: 1\.7\.0/u);
  assert.match(
    workflow,
    /GOVULNCHECK_MODULE_SUM: h1:4MQBuhmXbz2uepNJrf3v\+aaZLGDqw1JluwYboegA1qg=/u,
  );
  assert.match(govulnAction, /GOPROXY: https:\/\/proxy\.golang\.org/u);
  assert.match(govulnAction, /GOSUMDB: sum\.golang\.org/u);
  assert.match(govulnInstallScript, /go mod download -json/u);
  assert.match(
    govulnInstallScript,
    /go install "\$\{module\}\/cmd\/govulncheck@\$\{version\}"/u,
  );
  assert.match(govulnInstallScript, /go version -m "\$binary"/u);
  assert.match(govulnScanScript, /timeout --signal=TERM --kill-after=30s 10m/u);
  assert.match(
    govulnScanScript,
    /-db=https:\/\/vuln\.go\.dev -format=sarif \.\/\.\.\./u,
  );
});

test("Windows validation, golangci-lint install, and govulncheck guard delegate to composite actions", () => {
  const parsed = parseWorkflow(workflow);
  const windowsSteps = parsed.jobs["check-windows"].steps;
  const validateStep = windowsSteps.find(
    (step) => step.name === "Validate caller paths",
  );
  assert.equal(validateStep?.uses, "$/.github/actions/validate-go-paths");
  const installStep = windowsSteps.find(
    (step) => step.id === "install-golangci",
  );
  assert.equal(installStep?.uses, "$/.github/actions/install-golangci-lint");
  assert.equal(installStep?.with?.version, `\${{ env.GOLANGCI_LINT_VERSION }}`);
  assert.equal(installStep?.with?.sha256, `\${{ env.GOLANGCI_LINT_SHA256 }}`);

  const govulnSteps = parsed.jobs.govulncheck.steps;
  const classifyStep = govulnSteps.find(
    (step) => step.name === "Classify govulncheck result",
  );
  assert.equal(classifyStep?.uses, "$/.github/actions/govulncheck");
  assert.equal(
    classifyStep?.with?.["exit-code"],
    `\${{ steps.govulncheck.outputs.exit-code }}`,
  );
  assert.equal(
    classifyStep?.with?.sarif,
    `\${{ steps.govulncheck.outputs.sarif }}`,
  );
  assert.equal(classifyStep?.with?.version, `\${{ env.GOVULNCHECK_VERSION }}`);
  assert.match(guard, /^#!\/usr\/bin\/env bash$/mu);
});
