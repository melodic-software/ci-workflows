import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import actionsExpression from "../../scripts/actions-expression.cjs";
import { installStandardsComponent } from "../../scripts/install-standards-component.ts";
import temporaryDirectories from "../../scripts/temporary-directories.cjs";
import workflowContracts from "../../scripts/workflow-contracts-component.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";

const { evaluate } = actionsExpression;
const { parseWorkflow } = workflowYaml;
const { workflowContractsComponent } = workflowContracts;

const RUNNER = path.join(import.meta.dirname, "run.ts");
const REAL_STANDARDS_ROOT = process.env.REAL_STANDARDS_ROOT ?? "";
const LAYOUTS = ["workflow-contracts", "runner-policy"] as const;
const WORKFLOW = ".github/workflows/pr-require-checks.yml";

const workflowText = (group: string, job: string): string => `name: PR Require Checks
on: pull_request
permissions:
  contents: read
concurrency:
  group: ${group}
  cancel-in-progress: true
jobs:
  check-example:
    name: Check Example
${job}`;
const STEPS_JOB = `    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - run: 'true'
`;
const UNDECLARED_INPUT_JOB = `    uses: melodic-software/ci-workflows/.github/workflows/check-links-online.yml@main
    with:
      not-an-input: value
`;
const CANONICAL_GROUP = `\${{ github.workflow }}-\${{ github.event.pull_request.number || github.run_id }}`;
const FOLLOWS_EVERY_POLICY = workflowText(CANONICAL_GROUP, STEPS_JOB);

interface RunOptions {
  readonly workflow: string;
  readonly standardsRoot: string;
  readonly env?: Readonly<Record<string, string>>;
}

function checkPolicies({ workflow, standardsRoot, env = {} }: RunOptions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-policies-"));
  try {
    fs.mkdirSync(path.join(root, path.dirname(WORKFLOW)), { recursive: true });
    fs.writeFileSync(path.join(root, WORKFLOW), workflow);
    const summary = path.join(root, "summary.md");
    const { status, stdout } = spawnSync(process.execPath, [RUNNER], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        MODE: "enforcing",
        NAMING_OUTCOME: "success",
        CI_REPOSITORY_VISIBILITY: "public",
        GITHUB_REPOSITORY: "octo/example",
        GITHUB_STEP_SUMMARY: summary,
        STANDARDS_ROOT: standardsRoot,
        ...env,
      },
    });
    const written = fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "";
    return { status, log: stdout, summary: written };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function nameWorkflowContracts(standardsRoot: string, name: string): void {
  const shipped = workflowContractsComponent(standardsRoot);
  if (shipped === name) return;
  const components = path.join(standardsRoot, "components");
  fs.renameSync(path.join(components, shipped), path.join(components, name));
  const renamed = path.join(components, name);
  fs.renameSync(path.join(renamed, `${shipped}.mjs`), path.join(renamed, `${name}.mjs`));
  const importer = path.join(components, "concurrency-policy/concurrency-policy.mjs");
  const source = fs.readFileSync(importer, "utf8");
  fs.writeFileSync(importer, source.replaceAll(`../${shipped}/`, `../${name}/`));
}

async function copyWithPackages(contracts: string): Promise<string> {
  const standardsRoot = temporaryDirectories.makeTemporaryDirectory("standards-copy-");
  fs.cpSync(path.join(REAL_STANDARDS_ROOT, "components"), path.join(standardsRoot, "components"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  nameWorkflowContracts(standardsRoot, contracts);
  for (const component of [contracts, "concurrency-policy"]) {
    const entry = `${component}.mjs`;
    assert.deepEqual(await installStandardsComponent({ standardsRoot, component, entry }), {});
  }
  return standardsRoot;
}

function withStubStandards(
  reports: Readonly<Record<string, string>>,
  body: (standardsRoot: string) => void,
): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "policy-stubs-"));
  try {
    for (const [policy, script] of Object.entries(reports)) {
      const component = path.join(root, "components", policy);
      fs.mkdirSync(component, { recursive: true });
      const manifest = { name: policy, version: "1.0.0" };
      fs.writeFileSync(path.join(component, "package.json"), JSON.stringify(manifest));
      fs.writeFileSync(
        path.join(component, "package-lock.json"),
        JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { "": manifest } }),
      );
      fs.writeFileSync(path.join(component, `${policy}.mjs`), script);
    }
    body(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const reportScript = (findings: readonly object[], exitCode: number): string =>
  `process.stdout.write(${JSON.stringify(JSON.stringify({ findings }))}); process.exitCode = ${String(exitCode)};`;
const PASSES = reportScript([], 0);

test("a finding fails only in enforcing mode, and both modes name its policy, file and rule", () => {
  const finding = { rule: "some-rule", file: WORKFLOW, job: "check-example", message: "do this" };
  const stubs = {
    "workflow-contracts": reportScript([finding], 1),
    "concurrency-policy": reportScript([{ ...finding, level: "info" }], 0),
  };
  withStubStandards(stubs, (standardsRoot) => {
    for (const [mode, level, expected] of [
      ["enforcing", "error", 1],
      ["advisory", "warning", 0],
    ] as const) {
      const run = checkPolicies({
        workflow: FOLLOWS_EVERY_POLICY,
        standardsRoot,
        env: { MODE: mode },
      });
      assert.equal(run.status, expected, run.log);
      assert.ok(
        run.log.includes(
          `::${level} file=${WORKFLOW},title=workflow-contracts some-rule::job check-example: do this`,
        ),
        run.log,
      );
      assert.match(run.log, /^concurrency-policy: passed$/mu);
      assert.match(run.log, /::workflow-contracts did not pass\. Fix: .* Not a fix: /u);
      assert.ok(
        run.summary.includes(`- ${WORKFLOW}#check-example: some-rule: do this`),
        run.summary,
      );
    }
  });
});

test("a policy that cannot run fails enforcing mode and warns in advisory mode", () => {
  const stubs = {
    "workflow-contracts": 'process.stderr.write("config is unreadable"); process.exitCode = 2;',
    "concurrency-policy": PASSES,
  };
  withStubStandards(stubs, (standardsRoot) => {
    for (const root of [standardsRoot, ""]) {
      const options = { workflow: FOLLOWS_EVERY_POLICY, standardsRoot: root };
      const enforcing = checkPolicies(options);
      assert.equal(enforcing.status, 1, enforcing.log);
      assert.match(enforcing.log, /^workflow-contracts: could not run: /mu);
      const advisory = checkPolicies({ ...options, env: { MODE: "advisory" } });
      assert.equal(advisory.status, 0, advisory.log);
      assert.match(advisory.log, /::warning .*workflow-contracts/u);
    }
  });
});

test("a failed naming check fails enforcing mode only", () => {
  const stubs = { "workflow-contracts": PASSES, "concurrency-policy": PASSES };
  withStubStandards(stubs, (standardsRoot) => {
    const options = { workflow: FOLLOWS_EVERY_POLICY, standardsRoot };
    const failed = { NAMING_OUTCOME: "failure" };
    assert.equal(checkPolicies(options).status, 0);
    const enforcing = checkPolicies({ ...options, env: failed });
    assert.equal(enforcing.status, 1, enforcing.log);
    assert.match(enforcing.log, /::check-workflow-naming did not pass\./u);
    const advisory = checkPolicies({ ...options, env: { ...failed, MODE: "advisory" } });
    assert.equal(advisory.status, 0, advisory.log);
  });
});

test("a line break in a workflow's job id cannot start a workflow command", () => {
  const finding = {
    rule: "some-rule",
    file: WORKFLOW,
    job: "a\n::stop-commands::token",
    message: "do\r\n::error::this",
  };
  const stubs = {
    "workflow-contracts": reportScript([finding], 1),
    "concurrency-policy":
      'process.stderr.write("bad\\n::stop-commands::token"); process.exitCode = 2;',
  };
  withStubStandards(stubs, (standardsRoot) => {
    const { log, summary } = checkPolicies({ workflow: FOLLOWS_EVERY_POLICY, standardsRoot });
    const commands = log.match(/^::.*$/gmu) ?? [];
    assert.equal(commands.length, 2, log);
    assert.ok(commands.every((line) => line.startsWith("::error ")));
    assert.ok(
      summary.includes(`- ${WORKFLOW}#a ::stop-commands::token: some-rule: do ::error::this`),
      summary,
    );
  });
});

test("the policies install at the same time, so an outage does not add up", () => {
  const stubs = { "workflow-contracts": PASSES, "concurrency-policy": PASSES };
  withStubStandards(stubs, (standardsRoot) => {
    const bin = path.join(standardsRoot, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "npm"),
      `#!/bin/bash
echo run >>"$0.calls"
for _ in {1..200}; do
  if [[ "$(wc -l <"$0.calls")" -eq 2 ]]; then echo registry is down >&2; exit 1; fi
  sleep 0.05
done
echo installed one after the other >&2
exit 1
`,
      { mode: 0o755 },
    );
    const { status, log } = checkPolicies({
      workflow: FOLLOWS_EVERY_POLICY,
      standardsRoot,
      env: { MODE: "advisory", PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    assert.equal(status, 0, log);
    for (const policy of Object.keys(stubs)) {
      assert.match(log, new RegExp(`^${policy}: could not run: .*registry is down$`, "mu"));
    }
  });
});

test("an enforced policy fails advisory mode, and the others still only warn", () => {
  const finding = { rule: "some-rule", file: WORKFLOW, message: "do this" };
  const report = (policy: string, failing: string) =>
    policy === failing ? reportScript([finding], 1) : PASSES;
  for (const [failing, level, expected] of [
    ["workflow-contracts", "error", 1],
    ["concurrency-policy", "warning", 0],
  ] as const) {
    const stubs = {
      "workflow-contracts": report("workflow-contracts", failing),
      "concurrency-policy": report("concurrency-policy", failing),
    };
    withStubStandards(stubs, (standardsRoot) => {
      const run = checkPolicies({
        workflow: FOLLOWS_EVERY_POLICY,
        standardsRoot,
        env: { MODE: "advisory", ENFORCED_POLICIES: "workflow-contracts" },
      });
      assert.equal(run.status, expected, run.log);
      assert.ok(
        run.log.includes(`::${level} file=${WORKFLOW},title=${failing} some-rule::do this`),
        run.log,
      );
      assert.match(
        run.log,
        new RegExp(`^::${level} title=Workflow policies::${failing} did not pass\\.`, "mu"),
      );
      assert.match(
        run.summary,
        /^### Workflow policies \(advisory; enforcing: workflow-contracts\)$/mu,
      );
    });
  }
});

test("the naming check itself enforces when naming is an enforced policy", () => {
  const action = parseWorkflow(
    fs.readFileSync(path.join(import.meta.dirname, "action.yml"), "utf8"),
  );
  const { mode } = action.runs.steps.find(
    ({ id }: { readonly id?: string }) => id === "naming",
  ).with;
  for (const [given, enforced, expected] of [
    ["advisory", "", "advisory"],
    ["advisory", "workflow-contracts", "advisory"],
    ["advisory", "workflow-contracts check-workflow-naming", "enforcing"],
    ["enforcing", "", "enforcing"],
  ]) {
    const inputs = { mode: given, "enforced-policies": enforced };
    assert.equal(evaluate(mode, { inputs }), expected, `${given} ${enforced}`);
  }
});

test("an enforced policy that cannot run fails advisory mode", () => {
  const { status, log } = checkPolicies({
    workflow: FOLLOWS_EVERY_POLICY,
    standardsRoot: "",
    env: { MODE: "advisory", ENFORCED_POLICIES: "workflow-contracts" },
  });
  assert.equal(status, 1, log);
  assert.match(log, /^::error .*::workflow-contracts did not pass\./mu);
  assert.match(log, /^::warning .*::concurrency-policy did not pass\./mu);
});

test("only the named policies run, and an unknown name fails", () => {
  withStubStandards({ "workflow-contracts": PASSES }, (standardsRoot) => {
    const check = (env: Readonly<Record<string, string>>) =>
      checkPolicies({
        workflow: FOLLOWS_EVERY_POLICY,
        standardsRoot,
        env: { NAMING_OUTCOME: "skipped", ...env },
      });
    const { status, log } = check({ POLICIES: "workflow-contracts" });
    assert.equal(status, 0, log);
    assert.equal(log, "workflow-contracts: passed\n");
    for (const key of ["POLICIES", "ENFORCED_POLICIES"]) {
      const unknown = check({ [key]: "runner-rules" });
      assert.equal(unknown.status, 1, unknown.log);
      assert.match(unknown.log, /::"runner-rules" is not a policy\. Fix: /u);
    }
  });
});

test("either folder name in standards is run, the new one first, and neither fails closed", () => {
  const finding = { rule: "some-rule", file: WORKFLOW, message: "do this" };
  const check = (stubs: Readonly<Record<string, string>>) => {
    let run = { status: null as number | null, log: "" };
    withStubStandards(stubs, (standardsRoot) => {
      run = checkPolicies({
        workflow: FOLLOWS_EVERY_POLICY,
        standardsRoot,
        env: { POLICIES: "workflow-contracts", NAMING_OUTCOME: "skipped" },
      });
    });
    return run;
  };
  for (const layout of LAYOUTS) {
    const passing = check({ [layout]: PASSES });
    assert.equal(passing.status, 0, passing.log);
    assert.equal(passing.log, "workflow-contracts: passed\n");
    const refused = check({ [layout]: reportScript([finding], 1) });
    assert.equal(refused.status, 1, refused.log);
    assert.match(refused.log, /title=workflow-contracts some-rule::do this/u);
  }
  const both = check({ "runner-policy": PASSES, "workflow-contracts": reportScript([finding], 1) });
  assert.equal(both.status, 1, both.log);
  const neither = check({ "concurrency-policy": PASSES });
  assert.equal(neither.status, 1, neither.log);
  assert.match(
    neither.log,
    /could not run: components\/workflow-contracts\/workflow-contracts\.mjs is missing/u,
  );
});

test("the former policy id still selects and enforces the workflow contracts", () => {
  const finding = { rule: "some-rule", file: WORKFLOW, message: "do this" };
  withStubStandards({ "workflow-contracts": reportScript([finding], 1) }, (standardsRoot) => {
    const { status, log, summary } = checkPolicies({
      workflow: FOLLOWS_EVERY_POLICY,
      standardsRoot,
      env: {
        MODE: "advisory",
        POLICIES: "runner-policy",
        ENFORCED_POLICIES: "runner-policy workflow-contracts",
      },
    });
    assert.equal(status, 1, log);
    assert.match(log, /^::error .*::workflow-contracts did not pass\./mu);
    assert.doesNotMatch(log, /concurrency-policy/u);
    assert.match(summary, /\(advisory; enforcing: workflow-contracts\)/u);
  });
});

test("an unknown mode fails and says which value to set", () => {
  const { status, log } = checkPolicies({
    workflow: FOLLOWS_EVERY_POLICY,
    standardsRoot: "",
    env: { MODE: "off" },
  });
  assert.equal(status, 1);
  assert.match(log, /got "off"\. Fix: .*workflowPolicies.* Not a fix: /u);
});

for (const layout of LAYOUTS) {
  test(`the real policies with components/${layout} pass a good workflow and fail an undeclared input and a wrong group`, {
    skip: REAL_STANDARDS_ROOT === "" && "REAL_STANDARDS_ROOT is not set",
  }, async () => {
    const standardsRoot = await copyWithPackages(layout);
    const check = (workflow: string, mode: string) =>
      checkPolicies({ workflow, standardsRoot, env: { MODE: mode } });
    const good = check(FOLLOWS_EVERY_POLICY, "enforcing");
    assert.equal(good.status, 0, good.log);
    for (const [workflow, expected] of [
      [
        workflowText(CANONICAL_GROUP, UNDECLARED_INPUT_JOB),
        /title=workflow-contracts runner-target-contract::/u,
      ],
      [workflowText("one-group", STEPS_JOB), /title=concurrency-policy concurrency-group-drift::/u],
    ] as const) {
      const enforcing = check(workflow, "enforcing");
      assert.equal(enforcing.status, 1, enforcing.log);
      assert.match(enforcing.log, expected);
      const advisory = check(workflow, "advisory");
      assert.equal(advisory.status, 0, advisory.log);
      assert.match(advisory.log, expected);
    }
  });
}
