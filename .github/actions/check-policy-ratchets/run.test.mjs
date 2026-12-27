import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveRunChecksOptions } from "../resolve-run-checks-options/resolve.ts";
import { git, standardsDir, usePullRequest, useTempDir, writeFiles } from "./test-repo.mjs";

const RUN_SCRIPT = fileURLToPath(new URL("run.mjs", import.meta.url));
const ENGINE = "components/policy-ratchets/check-policy-ratchets.mjs";
const SHARED = JSON.parse(
  fs.readFileSync(path.join(standardsDir, path.dirname(ENGINE), "policy.json"), "utf8"),
);
const SAMPLE = "src/sample.mjs";
const WORKFLOW = ".github/workflows/sample.yml";

function automation(ratchets, runChecks) {
  return JSON.stringify({ schemaVersion: 1, checks: { ratchets, runChecks } });
}

function functionOf(parameterCount) {
  const names = Array.from({ length: parameterCount }, (_, i) => `p${i}`);
  return `export function sample(${names.join(", ")}) { return ${names.join(" + ")}; }\n`;
}

const OVER_SHARED_LIMIT = functionOf(SHARED.maxParams + 1);

function workflowOf(lineCount) {
  return `on: push\njobs: {}\n${"\n".repeat(lineCount - 2)}`;
}

function isolatedEnvironment(overrides) {
  const { AUTOMATION_CONFIG_PATH, BASE_REF, GITHUB_REF, GITHUB_SHA, ...rest } = process.env;
  return { ...rest, ...overrides };
}

function runNode(script, args, env) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: isolatedEnvironment(env),
  });
}

function runAction(t, workspace, env = {}) {
  const files = useTempDir(t);
  const output = path.join(files, "output");
  const summary = path.join(files, "summary");
  writeFiles(files, { output: "", summary: "" });
  const { status, stdout, stderr } = runNode(RUN_SCRIPT, [], {
    GITHUB_WORKSPACE: workspace,
    BASE_REF: "main",
    STANDARDS_DIR: standardsDir,
    GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary,
    ...env,
  });
  return {
    status,
    stdout,
    stderr,
    outputs: Object.fromEntries(
      fs
        .readFileSync(output, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((entry) => entry.split(/=(.*)/su, 2)),
    ),
    summary: fs.readFileSync(summary, "utf8"),
  };
}

function runLocalCli(workspace) {
  return runNode(path.join(standardsDir, ENGINE), ["--root", workspace, "--base-ref", "main"], {});
}

const SAME_VERDICTS = [
  ["no ratchets block", {}, { [SAMPLE]: OVER_SHARED_LIMIT }, "max-params"],
  [
    "a partial override that keeps the other limits",
    { maxInlineRunLines: 25 },
    { [SAMPLE]: OVER_SHARED_LIMIT },
    "max-params",
  ],
  [
    "a budget override that keeps the other budgets",
    { contextBudgets: { prompts: { maxLines: 9 } } },
    {
      "AGENTS.md": "a\n".repeat(SHARED.contextBudgets["AGENTS.md"].maxLines + 1),
    },
    "context-budget",
  ],
  [
    "a rule switched off with false",
    { bidiUnicode: false },
    { [SAMPLE]: "export const hidden = '\u200B';\n" },
    undefined,
  ],
  [
    "a rule switched on with true",
    { bidiUnicode: true },
    { [SAMPLE]: "export const hidden = '\u200B';\n" },
    "bidi-unicode",
  ],
  [
    "a file excluded from the hidden character rule",
    { bidiUnicodeExclude: ["src/**"] },
    { [SAMPLE]: "export const hidden = '\u200B';\n" },
    undefined,
  ],
  [
    "a workflow at the line limit",
    {},
    { [WORKFLOW]: workflowOf(SHARED.maxWorkflowLines) },
    undefined,
  ],
  [
    "a workflow one line over the limit",
    {},
    { [WORKFLOW]: workflowOf(SHARED.maxWorkflowLines + 1) },
    "max-workflow-lines",
  ],
  [
    "a new suppression without a category and a reason",
    {},
    { "sample.sh": "# shellcheck disable=SC2086\nls $a\n" },
    "no-suppression-growth",
  ],
];

for (const [title, ratchets, head, rule] of SAME_VERDICTS) {
  test(`the action and the local command agree on ${title}`, (t) => {
    const config = { "automation.json": automation(ratchets) };
    const workspace = usePullRequest(t, { base: config, head });
    const action = runAction(t, workspace);
    const local = runLocalCli(workspace);
    assert.equal(action.status, rule ? 1 : 0, action.stderr);
    assert.equal(action.status, local.status);
    assert.equal(action.stderr, local.stderr);
    assert.equal(action.stderr.includes(`[${rule}]`), rule !== undefined);
  });
}

test("a change that raises its own limit fails under the limit of the base", (t) => {
  const workspace = usePullRequest(t, {
    base: { "automation.json": automation({ maxParams: 3 }) },
    head: {
      "automation.json": automation({ maxParams: 9 }),
      [SAMPLE]: functionOf(4),
    },
  });
  const { status, stdout, stderr, outputs, summary } = runAction(t, workspace);
  assert.equal(status, 1);
  assert.match(stderr, /^\[error\] src\/sample\.mjs:1: \[max-params\] /u);
  assert.match(stdout, /policy-ratchets \(enforcing\): 1 blocking, 0 advisory/u);
  assert.deepEqual(outputs, {
    outcome: "failure",
    "config-source": "refs/remotes/origin/main:automation.json",
  });
  assert.match(summary, /1 blocking ratchet violation/u);
});

for (const [title, advisory] of [
  ["checks.ratchets.mode", automation({ mode: "advisory" })],
  ["checks.runChecks.policyRatchetsMode", automation({}, { policyRatchetsMode: "advisory" })],
]) {
  test(`${title} advisory counts from the base, also through the resolved run-checks options`, (t) => {
    const runAsWorkflow = (base) => {
      const workspace = usePullRequest(t, {
        base,
        head: { "automation.json": advisory, [SAMPLE]: OVER_SHARED_LIMIT },
      });
      const options = resolveRunChecksOptions({ rootDir: workspace });
      return runAction(t, workspace, {
        AUTOMATION_CONFIG_PATH: options["config-path"],
        POLICY_RATCHETS_MODE: options["policy-ratchets-mode"],
      });
    };
    assert.equal(runAsWorkflow({}).status, 1);
    const fromBase = runAsWorkflow({ "automation.json": advisory });
    assert.equal(fromBase.status, 0, fromBase.stderr);
    assert.equal(fromBase.outputs.outcome, "success");
    assert.match(fromBase.stdout, /^\[advisory\] src\/sample\.mjs:1: /u);
  });
}

test("the config path, the mode and the mutation report reach the engine", (t) => {
  const workspace = usePullRequest(t, {
    base: { "ci/settings.json": automation({ maxParams: 1 }) },
    head: {
      [SAMPLE]: functionOf(2),
      "mutation.json": JSON.stringify({
        files: [{ path: SAMPLE, killed: 0, survived: 2 }],
      }),
    },
  });
  const { status, stdout, outputs } = runAction(t, workspace, {
    AUTOMATION_CONFIG_PATH: "ci/settings.json",
    POLICY_RATCHETS_MODE: "advisory",
    MUTATION_REPORT_PATH: "mutation.json",
  });
  assert.equal(status, 0);
  assert.equal(outputs["config-source"], "refs/remotes/origin/main:ci/settings.json");
  assert.match(stdout, /\[max-params\]/u);
  assert.match(stdout, /\[diff-surviving-mutants\]/u);
});

test("without a base branch the settings of the working tree apply", (t) => {
  const workspace = usePullRequest(t, {
    head: {
      "automation.json": automation({ maxParams: 1 }),
      [SAMPLE]: functionOf(2),
    },
  });
  const { status, outputs } = runAction(t, workspace, { BASE_REF: "" });
  assert.equal(status, 1);
  assert.equal(outputs["config-source"], "working tree:automation.json");
});

test("invalid base settings give a warning", (t) => {
  const workspace = usePullRequest(t, {
    base: { "automation.json": "{ not json" },
    head: { "automation.json": automation({}) },
  });
  const { status, stdout, outputs } = runAction(t, workspace);
  assert.equal(status, 0);
  assert.match(
    stdout,
    /^::warning::policy-ratchets: .*origin\/main:automation\.json is not valid JSON/mu,
  );
  assert.match(outputs["config-source"], /\(invalid; shipped defaults\)$/u);
});

test("an invalid setting in the change fails the check and names the key", (t) => {
  const workspace = usePullRequest(t, {
    head: { "automation.json": automation({ maxParam: 9 }) },
  });
  const { status, stderr, outputs } = runAction(t, workspace);
  assert.equal(status, 1);
  assert.match(stderr, /checks\.ratchets\.maxParam is not a known setting/u);
  assert.deepEqual(outputs, { outcome: "failure" });
});

test("a base branch that was not fetched fails, although a local branch has its name", (t) => {
  const workspace = usePullRequest(t, {});
  git(workspace, ["branch", "release"]);
  const { status, stderr, outputs } = runAction(t, workspace, {
    BASE_REF: "release",
  });
  assert.equal(status, 1);
  assert.match(stderr, /refs\/remotes\/origin\/release does not resolve/u);
  assert.deepEqual(outputs, { outcome: "failure" });
});

test("a shallow pull request merge is compared with its first parent", (t) => {
  const origin = usePullRequest(t, {
    base: { [SAMPLE]: functionOf(1), "src/old.mjs": OVER_SHARED_LIMIT },
    head: { [SAMPLE]: functionOf(2) },
  });
  git(origin, ["switch", "-q", "main"]);
  writeFiles(origin, { "automation.json": automation({ mode: "auto" }) });
  git(origin, ["add", "-A"]);
  git(origin, ["commit", "-q", "-m", "settings"]);
  git(origin, ["merge", "-q", "--no-ff", "-m", "merge", "change"]);
  git(origin, ["update-ref", "refs/pull/1/merge", "HEAD"]);
  git(origin, ["reset", "-q", "--hard", "HEAD^1"]);
  writeFiles(origin, { "src/old.mjs": functionOf(1) });
  git(origin, ["commit", "-q", "-am", "repair"]);

  const workspace = useTempDir(t);
  git(workspace, ["init", "-q"]);
  const fetch = (depth, refspec) =>
    git(workspace, ["fetch", "-q", depth, `file://${origin}`, refspec]);
  fetch("--depth=2", "refs/pull/1/merge");
  git(workspace, ["checkout", "-q", "--detach", "FETCH_HEAD"]);
  fetch("--depth=1", "main:refs/remotes/origin/main");

  const merge = {
    GITHUB_REF: "refs/pull/1/merge",
    GITHUB_SHA: git(workspace, ["rev-parse", "HEAD"]).trim(),
  };
  assert.equal(runAction(t, workspace, merge).status, 0);
  writeFiles(workspace, { [SAMPLE]: OVER_SHARED_LIMIT });
  const worse = runAction(t, workspace, merge);
  assert.equal(worse.status, 1);
  assert.match(worse.stderr, /^\[error\] src\/sample\.mjs:1: /u);
});

test("a missing engine fails the check", (t) => {
  const workspace = usePullRequest(t, {});
  for (const [root, reason] of [
    ["", /STANDARDS_DIR is not set/u],
    [useTempDir(t), /check-policy-ratchets\.mjs does not exist/u],
  ]) {
    const { status, stderr, outputs } = runAction(t, workspace, {
      STANDARDS_DIR: root,
    });
    assert.equal(status, 1);
    assert.match(stderr, /^::error::policy-ratchets: the engine cannot be read/u);
    assert.match(stderr, reason);
    assert.deepEqual(outputs, { outcome: "failure" });
  }
});

const VALID_REPORT = {
  ok: true,
  mode: "enforcing",
  blockingFindings: [],
  advisoryFindings: [],
  configSource: "working tree:automation.json",
  filesScanned: 1,
  mutationReport: { status: "skip", survived: 0 },
};
const FINDING = { file: SAMPLE, rule: "max-params", message: "too many" };

function engineThatReports(changes, exitCode) {
  const report = JSON.stringify({ ...VALID_REPORT, ...changes });
  return `console.log(${JSON.stringify(report)});\nprocess.exitCode = ${exitCode};\n`;
}

test("a valid report with a matching exit code gives the verdict", (t) => {
  const root = useTempDir(t);
  const workspace = usePullRequest(t, {});
  for (const [changes, exitCode] of [
    [{}, 0],
    [{ ok: false, blockingFindings: [FINDING] }, 1],
  ]) {
    writeFiles(root, { [ENGINE]: engineThatReports(changes, exitCode) });
    const { status, stderr } = runAction(t, workspace, { STANDARDS_DIR: root });
    assert.equal(status, exitCode, stderr);
    assert.doesNotMatch(stderr, /without a valid report/u);
  }
});

test("the step summary lists each advisory finding, and its message once", (t) => {
  const root = useTempDir(t);
  const workspace = usePullRequest(t, {});
  const summaryOf = (advisoryFindings) => {
    writeFiles(root, { [ENGINE]: engineThatReports({ advisoryFindings }, 0) });
    return runAction(t, workspace, { STANDARDS_DIR: root }).summary;
  };
  const summary = summaryOf([
    { ...FINDING, line: 3 },
    { file: "a\n```\n.mjs", rule: "no-magic-id", message: "name its owner" },
    { ...FINDING, line: 9 },
  ]);
  assert.ok(
    summary.endsWith(
      `
#### Advisory findings: 3

\`\`\`text
[max-params] too many
- ${SAMPLE}:3
- ${SAMPLE}:9
[no-magic-id] name its owner
- a \`\`\` .mjs
\`\`\`
`,
    ),
    summary,
  );
  assert.doesNotMatch(summaryOf([]), /Advisory findings/u);
});

test("a file name with a line break cannot start a workflow command", (t) => {
  const workspace = usePullRequest(t, {
    head: { "a\n::error::x.mjs": OVER_SHARED_LIMIT },
  });
  const { status, stdout, stderr } = runAction(t, workspace);
  assert.equal(status, 1);
  assert.match(stderr, /^\[error\] a ::error::x\.mjs:1: \[max-params\] /u);
  assert.doesNotMatch(`${stdout}\n${stderr}`, /^::error::/mu);
});

test("a file name cannot start a workflow command in the middle of a line", (t) => {
  const workspace = usePullRequest(t, { head: { "a ##[error]x.mjs": OVER_SHARED_LIMIT } });
  const { status, stdout, stderr } = runAction(t, workspace);
  assert.equal(status, 1);
  assert.match(stderr, /^\[error\] a ## \[error\]x\.mjs:1: \[max-params\] /u);
  assert.doesNotMatch(`${stdout}\n${stderr}`, /##\[/u);
});

test("a mode that does not exist fails the check", (t) => {
  const { status, stderr, outputs } = runAction(t, usePullRequest(t, {}), {
    POLICY_RATCHETS_MODE: "off",
  });
  assert.equal(status, 1);
  assert.match(stderr, /--mode must be auto, enforcing, or advisory, got off/u);
  assert.deepEqual(outputs, { outcome: "failure" });
});

for (const [title, script] of [
  ["throws", 'throw new Error("broken");\n'],
  ["prints no report", "\n"],
  ["dies", 'process.kill(process.pid, "SIGKILL");\n'],
  ["reports success and exits 1", engineThatReports({}, 1)],
  [
    "reports findings and exits 0",
    engineThatReports({ ok: false, blockingFindings: [FINDING] }, 0),
  ],
  [
    "reports success with a blocking finding",
    engineThatReports({ blockingFindings: [FINDING] }, 0),
  ],
  ["reports success as text", engineThatReports({ ok: "true" }, 0)],
  ["prints an empty object", "console.log('{}');\n"],
  ...Object.keys(VALID_REPORT).map((field) => [
    `leaves out ${field}`,
    engineThatReports({ [field]: undefined }, 0),
  ]),
]) {
  test(`an engine that ${title} fails the check`, (t) => {
    const root = useTempDir(t);
    writeFiles(root, { [ENGINE]: script });
    const { status, stderr, outputs } = runAction(t, usePullRequest(t, {}), {
      STANDARDS_DIR: root,
    });
    assert.equal(status, 1);
    assert.match(stderr, /the engine ended without a valid report/u);
    assert.deepEqual(outputs, { outcome: "failure" });
  });
}
