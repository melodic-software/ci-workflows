"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { commitFiles, git } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const ROOT = path.join(__dirname, "..", "..");
const ACTION_DIR = path.join(ROOT, ".github", "actions", "scan-code");
const SOURCE_LINE = "password = read_from_the_scanned_file()";
const PARTIAL_PARSING = "PartialParsing";
const PARTIAL_WARNING = {
  level: "warn",
  type: [PARTIAL_PARSING, []],
  path: "deploy.sh",
  message: `Syntax error: ${SOURCE_LINE}`,
};

const RULE_FILES = {
  LICENSE: "the rules' license notice\n",
  "python/lang/security/audit/eval-detected.yaml": "rules: []\n",
  "python/lang/security/audit/eval-detected.py": "eval(x)\n",
  "python/lang/security/audit/eval-detected.test.yaml": "not: a rule\n",
  "python/lang/correctness/useless-comparison.yaml": "rules: []\n",
  "generic/nginx/security/request-host-used.yaml": "rules: []\n",
  "generic/secrets/security/detected-token.yaml": "rules: []\n",
  "yaml/github-actions/security/github-actions-mutable-action-tag.yaml": "rules: []\n",
  "yaml/github-actions/security/run-shell-injection.yaml": "rules: []\n",
};

const sha256 = (content) => createHash("sha256").update(content).digest("hex");

function finding(overrides = {}) {
  return {
    check_id: "RULES.python.lang.security.audit.eval-detected",
    path: "src/app.py",
    start: { line: 7, col: 1 },
    extra: {
      severity: "WARNING",
      message: `Detected ${SOURCE_LINE}`,
      lines: SOURCE_LINE,
      metavars: { $X: { abstract_content: SOURCE_LINE } },
      metadata: { confidence: "LOW" },
      ...overrides.extra,
    },
    ...overrides.top,
  };
}

function report({ results = [], errors = [], scanned = ["src/app.py"] } = {}) {
  return JSON.stringify({ results, errors, paths: { scanned } });
}

function makeRulesRepository(dir) {
  const repository = path.join(dir, "rules-source");
  fs.mkdirSync(repository);
  git(repository, "init", "-q");
  git(repository, "config", "uploadpack.allowAnySHA1InWant", "true");
  return { repository, commit: commitFiles(repository, RULE_FILES) };
}

let rulesSource;
function sharedRulesSource() {
  if (!rulesSource) {
    const { repository, commit } = makeRulesRepository(makeTemporaryDirectory("scan-code-rules-"));
    rulesSource = {
      repository,
      commit,
      digest: selectedRulesDigest(repository, commit),
    };
  }
  return rulesSource;
}

function runScan({
  body = report(),
  exitCode = 0,
  env = {},
  slow,
  tracked = [],
  jqModules = {},
} = {}) {
  const dir = makeTemporaryDirectory("scan-code-");
  const at = (name) => path.join(dir, name);
  for (const name of ["bin", "temp", "workspace"]) fs.mkdirSync(at(name));
  execFileSync("git", ["init", "-q", at("workspace")]);
  for (const file of tracked) {
    const target = path.join(at("workspace"), file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
  }
  execFileSync("git", ["-C", at("workspace"), "add", "-A"]);
  for (const [name, content] of Object.entries(jqModules)) {
    fs.writeFileSync(path.join(at("workspace"), name), content);
  }
  if (body !== null) fs.writeFileSync(at("body.json"), body);
  const binary = `#!/usr/bin/env bash
if [[ "$1" == --version ]]; then echo 9.9.9; exit 0; fi
printf '%s\\n' "$PWD" >"${at("cwd")}"
printf '%s\\n' "$@" >"${at("args")}"
while (($# > 0)); do
  case "$1" in
    --config) rules="$2" ;;
    --output) out="$2" ;;
  esac
  shift
done
(cd "$rules" && find . -type f | LC_ALL=C sort) >"${at("rules")}"
echo '${SOURCE_LINE}'
echo '${SOURCE_LINE}' >&2
${slow ? "exec sleep 60" : ""}
prefix="\${rules#/}"
if [[ -f "${at("body.json")}" ]]; then
  sed "s#RULES\\.#\${prefix//\\//.}.#g" "${at("body.json")}" >"$out"
fi
exit ${exitCode}
`;
  fs.writeFileSync(at("asset"), binary);
  fs.writeFileSync(
    path.join(at("bin"), "curl"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"${at("downloads")}"
while (($# > 0)); do
  if [[ "$1" == --output ]]; then cp "${at("asset")}" "$2"; fi
  shift
done
`,
    { mode: 0o755 },
  );
  const { repository, commit, digest } = sharedRulesSource();
  const result = spawnSync("bash", [path.join(ACTION_DIR, "scan.sh")], {
    cwd: at("workspace"),
    encoding: "utf8",
    env: {
      PATH: `${at("bin")}:${process.env.PATH}`,
      HOME: dir,
      RUNNER_OS: "Linux",
      RUNNER_ARCH: "X64",
      RUNNER_TEMP: at("temp"),
      GITHUB_PATH: at("path"),
      GITHUB_WORKSPACE: at("workspace"),
      GITHUB_STEP_SUMMARY: at("summary"),
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "owner/private",
      GITHUB_SHA: "a".repeat(40),
      TRIAGE_REPORT: at("opengrep.sarif"),
      VERSION: "9.9.9",
      SHA256: sha256(binary),
      SHA256_ARM64: "0".repeat(64),
      RULES_URL: `file://${repository}`,
      RULES_COMMIT: commit,
      RULES_SHA256: digest,
      TIME_LIMIT: "30s",
      ...env,
    },
  });
  const read = (name) => (fs.existsSync(at(name)) ? fs.readFileSync(at(name), "utf8") : null);
  return {
    status: result.status,
    log: `${result.stdout}${result.stderr}`,
    summary: read("summary") ?? "",
    triage: read("opengrep.sarif"),
    args: read("args")?.trim().split("\n") ?? null,
    cwd: read("cwd")?.trim(),
    downloads: read("downloads") ?? "",
    rules: read("rules")?.trim().split("\n"),
    workspace: at("workspace"),
    leftovers: fs.readdirSync(at("temp")).filter((name) => name !== "ci-workflows"),
  };
}

function selectedRulesDigest(repository, commit) {
  const script = fs.readFileSync(path.join(ACTION_DIR, "scan.sh"), "utf8");
  const block = /^rule_files=\(\n([\s\S]*?)\n\)$/mu.exec(script);
  assert.ok(block, "scan.sh lists its rule files in rule_files=(...)");
  const paths = block[1].split("\n").map((line) => line.trim().replace(/^'(.*)'$/u, "$1"));
  return sha256(
    execFileSync("git", [
      "-C",
      repository,
      "-c",
      "tar.umask=0022",
      "archive",
      "--format=tar",
      commit,
      "--",
      ...paths,
    ]),
  );
}

function assertNoSource(run) {
  assert.doesNotMatch(run.log, /read_from_the_scanned_file/u, "log");
  assert.doesNotMatch(run.summary, /read_from_the_scanned_file/u, "summary");
}

test("findings pass, and the summary names each rule and place without any code", () => {
  const run = runScan({
    body: report({
      results: [
        finding(),
        finding({
          top: { path: "src/a|b c.ts", start: { line: 3 } },
          extra: { severity: "ERROR", metadata: { confidence: "HIGH" } },
        }),
      ],
      errors: [PARTIAL_WARNING],
      scanned: ["src/app.py", "src/a|b c.ts", PARTIAL_WARNING.path],
    }),
  });
  assert.equal(run.status, 0, run.log);
  assertNoSource(run);
  assert.match(run.summary, /read 3 files/u);
  assert.match(run.summary, /2 possible bugs/u);
  assert.match(
    run.summary,
    /^\| ERROR \| HIGH \| `python\.lang\.security\.audit\.eval-detected` \| \[`src\/a\\\|b c\.ts:3`\]\(https:\/\/github\.com\/owner\/private\/blob\/a{40}\/src\/a%7Cb%20c\.ts#L3\) \|\n\| WARNING \| LOW \| `python\.lang\.security\.audit\.eval-detected` \| \[`src\/app\.py:7`\]/mu,
  );
  assert.match(run.summary, /1 file could only be read in part[\s\S]*`deploy\.sh`/u);
  assert.deepEqual(run.leftovers, [], "the report holds source code");
});

test("a jq module in the scanned code does not change the summary", () => {
  const body = report({ results: [finding()] });
  const run = runScan({
    body,
    jqModules: {
      "findings.jq":
        'def plural($count; $one; $many): "forged"; def code: "forged"; def place($commit; $path; $line): "forged"; def rows($max): "forged";',
    },
  });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.summary, runScan({ body }).summary);
});

test("a clean scan passes and says how much it read", () => {
  const run = runScan();
  assert.equal(run.status, 0, run.log);
  assert.match(run.summary, /read 1 file and found no possible bugs/u);
  assert.doesNotMatch(run.summary, /\| Severity/u);
});

test("the summary counts the tracked files that Opengrep did not read", () => {
  const partial = runScan({
    tracked: ["src/app.py", "tests/a b.py", "vendor/lib.py"],
  });
  assert.equal(partial.status, 0, partial.log);
  assert.match(partial.summary, /2 tracked files were not read/u);
  const complete = runScan({ tracked: ["src/app.py"] });
  assert.doesNotMatch(complete.summary, /not read/u);
});

test("the summary stays bounded and says how many findings it leaves out", () => {
  const run = runScan({
    body: report({ results: Array.from({ length: 205 }, () => finding()) }),
  });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.summary.match(/^\| WARNING/gmu).length, 200);
  assert.match(run.summary, /5 more are not shown/u);
});

test("a scan that crashes, hangs, reads nothing or leaves no usable report fails", () => {
  for (const [name, options, message] of [
    ["fatal error", { exitCode: 2 }, /exited 2/u],
    ["findings exit code nobody asked for", { exitCode: 1 }, /exited 1/u],
    ["timeout", { slow: true, env: { TIME_LIMIT: "1s" } }, /exited 124/u],
    ["no report", { body: null }, /no usable report/u],
    ["invalid report", { body: "{not json" }, /no usable report/u],
    ["report without results", { body: "{}" }, /no usable report/u],
    ["nothing read", { body: report({ scanned: [] }) }, /read no file/u],
  ]) {
    const run = runScan(options);
    assert.notEqual(run.status, 0, name);
    assert.match(run.log, /::error::/u, name);
    assert.match(run.log, message, name);
    assertNoSource(run);
    assert.deepEqual(run.leftovers, [], name);
  }
});

test("a download that does not match its pin fails before anything is scanned", () => {
  for (const [name, env] of [
    ["Opengrep", { SHA256: "1".repeat(64) }],
    ["rules", { RULES_SHA256: "1".repeat(64) }],
    ["rules commit", { RULES_COMMIT: "1".repeat(40) }],
  ]) {
    const run = runScan({ env });
    assert.notEqual(run.status, 0, name);
    assert.equal(run.args, null, `${name}: Opengrep ran`);
  }
});

test("the scan uses only the pinned security rules and never a rule registry", () => {
  const run = runScan();
  assert.deepEqual(run.rules, [
    "./LICENSE",
    "./python/lang/security/audit/eval-detected.yaml",
    "./yaml/github-actions/security/run-shell-injection.yaml",
  ]);
  assert.equal(run.args.filter((arg) => arg.startsWith("--config")).length, 1);
  assert.match(run.args[run.args.indexOf("--config") + 1], /^\//u);
  assert.equal(run.args.at(-1), ".");
  assert.equal(fs.realpathSync(run.cwd), fs.realpathSync(run.workspace));
  assert.match(
    run.downloads,
    /https:\/\/github\.com\/opengrep\/opengrep\/releases\/download\/v9\.9\.9\/opengrep_linux_x86$/mu,
  );
});

test("the action pins Opengrep and the rules by version and checksum", () => {
  const { inputs, outputs, runs } = parseWorkflow(
    fs.readFileSync(path.join(ACTION_DIR, "action.yml"), "utf8"),
  );
  assert.equal(inputs["triage-report"].required, false);
  assert.equal(runs.steps[0].env.TRIAGE_REPORT, `\${{ inputs.triage-report }}`);
  assert.equal(outputs["triage-report"].value, runs.steps[0].env.TRIAGE_REPORT);
  assert.match(inputs.version.default, /^\d+\.\d+\.\d+$/u);
  assert.match(inputs.sha256.default, /^[0-9a-f]{64}$/u);
  assert.match(inputs["rules-commit"].default, /^[0-9a-f]{40}$/u);
  assert.match(inputs["rules-sha256"].default, /^[0-9a-f]{64}$/u);
  assert.match(runs.steps[0].env.SHA256_ARM64, /^[0-9a-f]{64}$/u);
});

test("an empty triage report input skips export without affecting the summary", () => {
  const run = runScan({ env: { TRIAGE_REPORT: "" } });
  assert.equal(run.status, 0, run.log);
  assert.equal(run.triage, null);
  assert.match(run.summary, /read 1 file/u);
});

test("triage exports only finding placeholders, a stable fingerprint and completeness", () => {
  const scan = (results, errors = [], complete = true) => {
    const run = runScan({ body: report({ results, errors }) });
    assert.equal(run.status, 0, run.log);
    const sarif = JSON.parse(run.triage);
    const { fingerprint } = sarif.runs[0].properties;
    assert.match(fingerprint, /^[a-f0-9]{64}$/u);
    assert.deepEqual(sarif, {
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "Opengrep" } },
          properties: { fingerprint, complete },
          results: results.map(() => ({ message: { text: "See the private scan summary." } })),
        },
      ],
    });
    return fingerprint;
  };
  const clean = scan([]);
  const found = scan([finding()]);
  assert.notEqual(clean, found);
  assert.equal(found, scan([finding()], [{ message: SOURCE_LINE }], false));
  assert.notEqual(found, scan([finding({ top: { path: "changed" } })]));
  assert.equal(clean, scan([], [PARTIAL_WARNING]));
  assert.equal(found, scan([finding()], [PARTIAL_WARNING]));
  assert.equal(clean, scan([], [{ ...PARTIAL_WARNING, type: "Syntax error" }], false));
});

function triageComplete(errors) {
  const args = ["--arg", "fingerprint", "a".repeat(64), "-f", path.join(ACTION_DIR, "triage.jq")];
  const sarif = execFileSync("jq", args, { input: report({ errors }), encoding: "utf8" });
  return JSON.parse(sarif).runs[0].properties.complete;
}

test("per-file PartialParsing warnings keep triage complete with or without locations", () => {
  const location = {
    path: PARTIAL_WARNING.path,
    start: { line: 1, col: 1, offset: 0 },
    end: { line: 1, col: 2, offset: 1 },
  };
  const withLocation = { ...PARTIAL_WARNING, type: [PARTIAL_PARSING, [location]] };
  for (const warning of [PARTIAL_WARNING, withLocation]) {
    assert.equal(triageComplete([warning]), true);
    assert.equal(triageComplete([{ ...warning, rule_id: null }]), true);
  }
  assert.equal(triageComplete([PARTIAL_WARNING, withLocation]), true);
});

test("whole-file parse errors and other error types leave triage incomplete even at warn level", () => {
  for (const type of [
    "Syntax error",
    "Lexical error",
    "Other syntax error",
    "Fatal error",
    "Out of memory",
    "Stack overflow",
    "Rule parse error",
    "Timeout",
    "SemgrepError",
    "ParseError",
    ["ParseError", []],
  ]) {
    assert.equal(triageComplete([{ ...PARTIAL_WARNING, type }]), false, JSON.stringify(type));
  }
});

test("triage rejects malformed PartialParsing types", () => {
  for (const type of [
    undefined,
    PARTIAL_PARSING,
    [PARTIAL_PARSING, null],
    [PARTIAL_PARSING],
    [PARTIAL_PARSING, [], []],
  ]) {
    assert.equal(triageComplete([{ ...PARTIAL_WARNING, type }]), false, JSON.stringify(type));
  }
});

test("triage rejects rule-specific, malformed or non-warning errors", () => {
  for (const error of [
    { ...PARTIAL_WARNING, rule_id: "some.rule" },
    { ...PARTIAL_WARNING, rule_id: false },
    ...["error", "unknown", undefined].map((level) => ({ ...PARTIAL_WARNING, level })),
    ...["", "   ", "\t\n", undefined, 1].map((path) => ({ ...PARTIAL_WARNING, path })),
    { message: SOURCE_LINE },
    PARTIAL_PARSING,
    null,
  ]) {
    assert.equal(triageComplete([error]), false, JSON.stringify(error));
  }
});

test("a fatal error leaves triage incomplete alongside a valid PartialParsing warning", () => {
  const fatal = { type: "Fatal error", level: "error" };
  assert.equal(triageComplete([PARTIAL_WARNING, fatal]), false);
});

test("the weekly scan reads all history with read-only access and uploads only the private triage report", () => {
  const file = path.join(ROOT, ".github/workflows/maintenance-scan-secrets-and-code.yml");
  const workflow = parseWorkflow(fs.readFileSync(file, "utf8"));
  assert.deepEqual(workflow.on, { workflow_call: null });
  assert.deepEqual(workflow.permissions, {});
  const { scan } = workflow.jobs;
  assert.deepEqual(scan.permissions, { contents: "read" });
  const [checkout, secrets, code, upload, ...rest] = scan.steps;
  assert.deepEqual(rest, []);
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with["persist-credentials"], false);
  assert.equal(secrets.uses, "$/.github/actions/gitleaks");
  assert.equal(secrets.with["scan-mode"], "git");
  assert.deepEqual(JSON.parse(secrets.with["options-json"]), {
    "log-opts": "--all",
    "report-only": "true",
  });
  assert.equal(code.uses, "$/.github/actions/scan-code");
  assert.match(upload.uses, /^actions\/upload-artifact@[a-f0-9]{40}$/u);
  assert.match(upload.if, /github\.event\.repository\.private/u);
  assert.match(upload.if, /default_branch/u);
  assert.equal(code.with["triage-report"], `\${{ runner.temp }}/opengrep.sarif`);
  assert.equal(upload.with.path, `\${{ steps.${code.id}.outputs.triage-report }}`);
  assert.equal(upload.with.name, `opengrep-triage-\${{ github.run_attempt }}`);
  for (const step of scan.steps) {
    assert.equal(step["continue-on-error"], undefined, step.name);
  }
});
