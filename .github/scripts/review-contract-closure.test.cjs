"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");

async function loadEsm(relPath) {
  return await import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);
}

test("computeReviewContractDigest hashes all review-reachable contract files via transitive import closure and ignores unrelated repo files", async () => {
  const { collectReviewContractPaths, computeReviewContractDigest } = await loadEsm(
    ".github/scripts/review-contract-digest.mjs",
  );
  const realPaths = new Set(collectReviewContractPaths(REPO_ROOT));
  for (const required of [
    "package.json",
    "package-lock.json",
    "packages/automation-core/package.json",
    ".github/workflows/review-pull-request.yml",
    ".github/workflows/_resolve-pr-context.yml",
    ".github/workflows/_partitioned-agent-stage.yml",
    ".github/workflows/_execute-agent.yml",
    ".github/actions/publish-pr-verdict/action.yml",
    ".github/actions/resolve-incremental-review/action.yml",
    ".github/actions/resolve-workflow-options/action.yml",
    ".github/actions/setup-agent-runner/action.yml",
    ".github/actions/install-subprocess-isolation/action.yml",
    ".github/actions/collect-pr-review-context/action.yml",
    ".github/actions/run-automation-script/dispatch.mjs",
    ".github/actions/run-automation-script/dispatch-bash.sh",
    ".github/actions/run-automation-core/commands/pr-verdict-incremental.ts",
    ".github/actions/run-automation-core/commands/pr-diff.ts",
    ".github/actions/run-automation-core/commands/vendored-paths.ts",
    ".github/actions/run-automation-core/commands/codex-security-finding.ts",
    ".github/scripts/automation-pr-review-state.mjs",
    ".github/scripts/automation-pr-review-caller.mjs",
    ".github/scripts/automation-pr-switch-matrix.sh",
    ".github/scripts/collect-owner-release.mjs",
    ".github/scripts/review-base-trust.mjs",
    ".github/scripts/review-contract-digest.mjs",
    ".github/scripts/pr-git.mjs",
    ".github/scripts/stage-security-coverage.mjs",
    ".github/scripts/stage-workflow-payload.mjs",
    ".github/scripts/review-contract-closure.mjs",
    ".node-version",
    ".github/osv-scanner-pin.json",
    ".github/actions/install-claude-code/install.cjs",
    ".github/actions/check-static-analysis/install-golangci.sh",
    ".github/actions/check-static-analysis/install-sqruff.sh",
    ".github/actions/check-static-analysis/tools/gdscript.mjs",
    ".github/actions/install-golangci-lint/action.yml",
    ".github/actions/install-golangci-lint/install-linux.sh",
    ".github/actions/typos/action.yml",
    ".github/actions/ruff/action.yml",
    ".github/actions/editorconfig-checker/action.yml",
    ".github/actions/check-jsonschema/install.sh",
    ".github/actions/check-jsonschema/requirements.txt",
    ".github/scripts/review-contract-code-paths.mjs",
    ".github/scripts/review-contract-shell-paths.mjs",
    ".github/actions/run-automation-core/command-modules.ts",
    ".github/actions/run-automation-core/commands/telemetry.ts",
    ".github/actions/run-automation-core/commands/work-simplify.ts",
    ".github/actions/run-automation-core/commands/harness-problems.ts",
    ".github/actions/scan-upload/scan.cjs",
    ".github/actions/scan-upload/leak-scan.mjs",
    ".github/scripts/load-standards-module.cjs",
    ".github/scripts/standards-engines/github-actions-conventions/workflow-yaml.mjs",
    "schemas/lane-outcome.v1.schema.json",
    "vendor/yaml.min.cjs",
    "packages/automation-core/src/index.ts",
    "packages/automation-core/src/capabilities/index.ts",
    "packages/automation-core/src/capabilities/pull-request-review/index.ts",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.ts",
    "packages/automation-core/src/capabilities/diff-partitioning/index.ts",
    "packages/automation-core/src/shared/agent-execution/index.ts",
  ]) {
    assert.equal(realPaths.has(required), true, `${required} must be covered by review contract`);
  }
  for (const wfRel of [
    ".github/workflows/review-pull-request.yml",
    ".github/workflows/_resolve-pr-context.yml",
    ".github/workflows/_partitioned-agent-stage.yml",
    ".github/workflows/_execute-agent.yml",
  ]) {
    const wfText = fs.readFileSync(path.join(REPO_ROOT, wfRel), "utf8");
    for (const match of wfText.matchAll(/uses:\s*\$\/(\.github\/actions\/[A-Za-z0-9._-]+)/gu)) {
      const actionYml = `${match[1]}/action.yml`;
      assert.equal(realPaths.has(actionYml), true, `${actionYml} referenced by ${wfRel}`);
    }
  }
  for (const unrelated of [
    ".github/workflows/run-checks.yml",
    ".github/workflows/merge-pull-request.yml",
    ".github/actions/run-automation-core/commands/unblock.ts",
    ".github/actions/run-automation-core/commands/checks.ts",
    ".github/actions/run-automation-core/test-helpers.ts",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.test.ts",
    "README.md",
  ]) {
    assert.equal(
      realPaths.has(unrelated),
      false,
      `${unrelated} must not bust the review contract digest`,
    );
  }

  const tmp = makeTemporaryDirectory("review-contract-digest-");
  const write = (rel, content) => {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  };
  const baseFiles = {
    ".node-version": "24\n",
    "package.json":
      '{"name":"root","imports":{"#scripts/*":"./.github/scripts/*","#automation-core":"./packages/automation-core/src/index.ts"}}\n',
    "package-lock.json": '{"lockfileVersion":3}\n',
    "packages/automation-core/package.json": '{"name":"automation-core"}\n',
    ".github/workflows/review-pull-request.yml":
      "name: review\njobs:\n  a:\n    uses: $/.github/workflows/_resolve-pr-context.yml\n  b:\n    uses: $/.github/workflows/_partitioned-agent-stage.yml\n  c:\n    uses: $/.github/workflows/_execute-agent.yml\n  d:\n    uses: $/.github/workflows/merge-pull-request.yml\n  e:\n    steps:\n      - uses: $/.github/actions/publish-pr-verdict\n",
    ".github/workflows/_resolve-pr-context.yml":
      'name: resolve\nsteps:\n  - uses: $/.github/actions/resolve-incremental-review\n  - uses: $/.github/actions/collect-pr-review-context\n  - uses: $/.github/actions/run-automation-core\n    with:\n      command: partition-pr-diff\n  - uses: $/.github/actions/run-automation-core\n    with:\n      command: batch\n      options-json: \'{"payload-json":"[{\\"command\\":\\"reduce-pr-verdicts\\"}]"}\'\n  - uses: $/.github/actions/run-automation-core\n    with:\n      command: ensure-provider-cli\n  - uses: $/.github/actions/run-automation-script\n    with:\n      script: automation-pr-switch-matrix.sh\n',
    ".github/workflows/_partitioned-agent-stage.yml":
      "name: stage\nsteps:\n  - uses: $/.github/actions/run-automation-script\n    with:\n      script: stage-workflow-payload:pr-plan-stages\n",
    ".github/workflows/_execute-agent.yml":
      "name: exec\nsteps:\n  - uses: $/.github/actions/setup-agent-runner\n",
    ".github/workflows/run-checks.yml": "name: unrelated\n",
    ".github/workflows/merge-pull-request.yml": "name: merge\n",
    ".github/scripts/automation-pr-review-state.mjs":
      'import "#scripts/review-base-trust.mjs";\nimport "./pr-git.mjs";\nimport "./workflow-yaml.cjs";\nconst REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");\nexport const v = path.join(REPO_ROOT, "schemas/review.schema.json");\n',
    "schemas/review.schema.json": "{}\n",
    ".github/scripts/review-base-trust.mjs":
      'import { GITHUB_DIR as DIR } from "./automation-pr-review-caller.mjs";\nexport const t = path.join(DIR, "data", "trust.json");\n',
    ".github/data/trust.json": "{}\n",
    ".github/scripts/automation-pr-review-caller.mjs":
      'export const GITHUB_DIR = fileURLToPath(new URL("..", import.meta.url));\n',
    ".github/scripts/pr-git.mjs": "export const g = 1;\n",
    ".github/scripts/automation-pr-switch-matrix.sh": "#!/bin/sh\n",
    ".github/scripts/workflow-yaml.cjs":
      'const path = require("node:path");\nrequire("./load-standards-module.cjs");\nmodule.exports = path.join(__dirname, "standards-engines");\n',
    ".github/scripts/load-standards-module.cjs": "module.exports = (file) => require(file);\n",
    ".github/scripts/standards-engines/github-actions-conventions/workflow-yaml.mjs":
      "export const y = 1;\n",
    ".github/scripts/stage-security-coverage.mjs": "export const s = 1;\n",
    ".github/scripts/stage-workflow-payload.mjs":
      'import "./stage-security-coverage.mjs";\nexport const w = 1;\n',
    ".github/actions/run-automation-core/action.yml": "name: core\n",
    ".github/actions/run-automation-core/cli.ts":
      "export const c = (spec: string) => import(spec);\n",
    ".github/actions/run-automation-core/install-provider-cli.sh":
      'node "$action_dir/../install-claude-code/install.cjs"\n',
    ".github/actions/install-claude-code/install.cjs": "module.exports = 1;\n",
    ".github/actions/run-automation-core/install-check-tools.sh": `action_dir="$(cd "$(dirname "$\{BASH_SOURCE[0]}")" && pwd)"\nactions_root="$(cd "$action_dir/.." && pwd)"\nbash "$actions_root/check-static-analysis/install-golangci.sh"\n`,
    ".github/actions/check-static-analysis/install-golangci.sh": `installer_dir="$(cd -- "$(dirname -- "$\{BASH_SOURCE[0]}")/../install-golangci-lint" && pwd)"\naction_yml="$installer_dir/action.yml"\nexec bash "$installer_dir/install-linux.sh"\n`,
    ".github/actions/install-golangci-lint/action.yml": "name: golangci\n",
    ".github/actions/install-golangci-lint/install-linux.sh": "#!/bin/sh\n",
    ".github/actions/run-automation-core/commands/pr-diff.ts":
      'import "./vendored-paths.ts";\nexport const d2 = 1;\n',
    ".github/actions/run-automation-core/commands/vendored-paths.ts": "export const vp = 1;\n",
    ".github/actions/run-automation-core/commands/pr-verdict-incremental.ts":
      "export const v3 = 1;\n",
    ".github/actions/run-automation-core/commands/pr-verdicts.ts":
      'import "#automation-core";\nimport "./pr-verdict-incremental.ts";\nimport "./codex-security-finding.ts";\nexport const v7 = 1;\n',
    ".github/actions/run-automation-core/commands/codex-security-finding.ts":
      "export const cs = 1;\n",
    ".github/actions/run-automation-core/commands/unblock.ts": "export const u = 1;\n",
    ".github/actions/run-automation-script/action.yml": "name: run-script\n",
    ".github/actions/run-automation-script/dispatch.mjs":
      'const state = () => import("../../scripts/automation-pr-review-state.mjs");\nconst other = () => import("../../scripts/unrelated-ops.mjs");\n\nexport const OPERATIONS = Object.freeze({\n  "pr-review:resolve-incremental-state": async (runtime) => (await state()).run(runtime),\n  "other:run": async (runtime) =>\n    (await other()).run(runtime),\n});\n',
    ".github/scripts/unrelated-ops.mjs": "export const un = 1;\n",
    ".github/actions/publish-pr-verdict/action.yml": "name: publish\n",
    ".github/actions/resolve-incremental-review/action.yml":
      "name: resolve-inc\nruns:\n  steps:\n    - uses: $/.github/actions/run-automation-script\n      with:\n        script: pr-review:resolve-incremental-state\n",
    ".github/actions/collect-pr-review-context/action.yml": "name: collect\n",
    ".github/actions/setup-agent-runner/action.yml":
      "name: setup-runner\nruns:\n  steps:\n    - uses: $/.github/actions/setup-pinned-node\n",
    ".github/actions/setup-pinned-node/action.yml": "name: pinned-node\n",
    "packages/automation-core/src/index.ts": 'export * from "./capabilities/index.ts";\n',
    "packages/automation-core/src/capabilities/index.ts":
      'export * from "./pull-request-review/incremental-review.ts";\n',
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.ts":
      "export const r = 1;\n",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.test.ts":
      "export const testV = 1;\n",
    "packages/automation-core/src/capabilities/diff-partitioning/index.ts":
      "export const dp = 1;\n",
    "packages/automation-core/src/capabilities/merge-risk-classifier/index.ts":
      "export const mc = 1;\n",
    "packages/automation-core/src/capabilities/merge-risk-policy/index.ts":
      "export const mp = 1;\n",
    "packages/automation-core/src/capabilities/policy-cascade/index.ts": "export const pc2 = 1;\n",
    "packages/automation-core/src/shared/agent-execution/index.ts": "export const ae = 1;\n",
    "README.md": "docs v1\n",
  };
  for (const [rel, content] of Object.entries(baseFiles)) write(rel, content);

  const baseline = computeReviewContractDigest(tmp);
  assert.match(baseline, /^[0-9a-f]{64}$/u);
  assert.equal(computeReviewContractDigest(tmp), baseline);

  write(".github/workflows/run-checks.yml", "name: unrelated v2\n");
  write(".github/workflows/merge-pull-request.yml", "name: merge v2\n");
  write(".github/actions/run-automation-core/commands/unblock.ts", "export const u = 2;\n");
  write(".github/scripts/unrelated-ops.mjs", "export const un = 2;\n");
  write("README.md", "docs v2\n");
  write(
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.test.ts",
    "export const testV = 2;\n",
  );
  assert.equal(computeReviewContractDigest(tmp), baseline);

  for (const contractFile of [
    ".node-version",
    "packages/automation-core/src/index.ts",
    "packages/automation-core/src/capabilities/index.ts",
    ".github/scripts/standards-engines/github-actions-conventions/workflow-yaml.mjs",
    ".github/scripts/load-standards-module.cjs",
    ".github/actions/install-claude-code/install.cjs",
    ".github/actions/check-static-analysis/install-golangci.sh",
    ".github/actions/install-golangci-lint/action.yml",
    ".github/actions/install-golangci-lint/install-linux.sh",
    ".github/scripts/review-base-trust.mjs",
    ".github/data/trust.json",
    "schemas/review.schema.json",
    "package.json",
    "package-lock.json",
    "packages/automation-core/package.json",
    ".github/workflows/review-pull-request.yml",
    ".github/actions/publish-pr-verdict/action.yml",
    ".github/actions/collect-pr-review-context/action.yml",
    ".github/actions/setup-agent-runner/action.yml",
    ".github/actions/setup-pinned-node/action.yml",
    ".github/actions/run-automation-script/dispatch.mjs",
    ".github/actions/run-automation-core/commands/pr-verdict-incremental.ts",
    ".github/actions/run-automation-core/commands/pr-diff.ts",
    ".github/actions/run-automation-core/commands/vendored-paths.ts",
    ".github/actions/run-automation-core/commands/codex-security-finding.ts",
    ".github/scripts/automation-pr-review-caller.mjs",
    ".github/scripts/automation-pr-switch-matrix.sh",
    ".github/scripts/pr-git.mjs",
    ".github/scripts/stage-security-coverage.mjs",
    ".github/scripts/stage-workflow-payload.mjs",
    "packages/automation-core/src/capabilities/pull-request-review/incremental-review.ts",
    "packages/automation-core/src/capabilities/diff-partitioning/index.ts",
    "packages/automation-core/src/shared/agent-execution/index.ts",
  ]) {
    write(contractFile, `${baseFiles[contractFile]}\n`);
    assert.notEqual(
      computeReviewContractDigest(tmp),
      baseline,
      `changing ${contractFile} must invalidate reviewContractDigest`,
    );
    write(contractFile, baseFiles[contractFile]);
  }

  const reviewCaller = ".github/workflows/review-pull-request.yml";
  const step = (uses, input) =>
    `${baseFiles[reviewCaller]}      - uses: $/.github/actions/${uses}\n        with:\n          ${input}\n`;
  const state = ".github/scripts/automation-pr-review-state.mjs";
  const rootConstant = 'const ROOT = path.resolve(import.meta.dirname, "..", "..");\n';
  const action = ".github/actions/publish-pr-verdict/action.yml";
  const runStep = (command) =>
    `name: publish\nruns:\n  steps:\n    - run: ${command}\n      shell: bash\n`;
  const shell = ".github/actions/run-automation-core/install-check-tools.sh";
  const ownDirectory = `here="$(cd "$(dirname -- "$\{BASH_SOURCE[0]}")" && pwd)"\n`;
  for (const [label, rel, content] of [
    ["a relative import", state, 'import "./gone.mjs";\n'],
    ["a package import", state, 'import "#scripts/gone.mjs";\n'],
    ["a computed import", state, "await import(someFile);\n"],
    ["a computed require", ".github/scripts/workflow-yaml.cjs", "require(someFile);\n"],
    ["a module URL", state, 'new URL("./gone.json", import.meta.url);\n'],
    [
      "a path from the module directory",
      state,
      'path.join(import.meta.dirname, "..", "gone.json");\n',
    ],
    ["a path from a root constant", state, `${rootConstant}path.join(ROOT, "gone.json");\n`],
    ["a template from a root constant", state, `${rootConstant}read(\`$\{ROOT}/gone.json\`);\n`],
    ["a computed path from a root constant", state, `${rootConstant}path.join(ROOT, name);\n`],
    ["a directory variable", state, "let current = import.meta.dirname;\n"],
    ["a bare join", state, 'join(import.meta.dirname, "gone.json");\n'],
    [
      "a template from the module directory",
      state,
      `read(\`$\{import.meta.dirname}/gone.json\`);\n`,
    ],
    [
      "a path from the module file",
      state,
      'path.join(path.dirname(import.meta.filename), "gone.json");\n',
    ],
    ["an unknown use of the module directory", state, "read(import.meta.dirname + name);\n"],
    ["an unknown use of the module URL", state, "read(import.meta.url);\n"],
    [
      "a path in a shell script",
      ".github/actions/run-automation-core/install-provider-cli.sh",
      'node "$here/../gone/install.cjs"\n',
    ],
    ["a script of the action", action, runStep('bash "$GITHUB_ACTION_PATH/gone.sh"')],
    ["a script beside the action", action, runStep('bash "$GITHUB_ACTION_PATH/../gone/run.sh"')],
    [
      "a script of the action expression",
      action,
      runStep(`bash "$\{{ github.action_path }}/gone.sh"`),
    ],
    ["a script beside the script", shell, `${ownDirectory}bash "$here/gone.sh"\n`],
    [
      "a data file beside the script",
      shell,
      `${ownDirectory}read_pin "$here/../gone/action.yml"\n`,
    ],
    ["a variable that extends itself", shell, `${ownDirectory}here="$here/lib"\n`],
    ["a variable that climbs", shell, `${ownDirectory}here="$(cd "$here/.." && pwd)"\n`],
    ["a computed script name", shell, `${ownDirectory}bash "$here/$tool.sh"\n`],
    ["a script in an unknown directory", shell, 'bash "$SOME_DIR/gone.sh"\n'],
    ["a script in a computed directory", shell, 'bash "$(find_dir "$1")/gone.sh"\n'],
    ["a script in a trimmed directory", shell, `bash "$\{SOME_DIR%/}/gone.sh"\n`],
    ["a script that runs from a link", shell, `here="$(readlink -f "$\{BASH_SOURCE[0]}")"\n`],
    ["an unknown command", reviewCaller, step("run-automation-core", "command: gone")],
    ["a missing command", reviewCaller, step("run-automation-core", "stage: code-review")],
    ["an empty batch", reviewCaller, step("run-automation-core", "command: batch")],
    ["an unknown operation", reviewCaller, step("run-automation-script", "script: gone:run")],
    [
      "a computed script",
      reviewCaller,
      step("run-automation-script", `script: $\{{ inputs.script }}`),
    ],
  ]) {
    write(rel, content);
    assert.throws(
      () => computeReviewContractDigest(tmp),
      /Unresolved review contract reference/u,
      label,
    );
    write(rel, baseFiles[rel]);
  }
  write(shell, `${baseFiles[shell]}work="$(mktemp -d)"\nnode "$work/cli.js"\n`);
  assert.doesNotThrow(() => computeReviewContractDigest(tmp), "a script in a temporary directory");
  write(shell, baseFiles[shell]);
  assert.equal(computeReviewContractDigest(tmp), baseline);

  fs.rmSync(path.join(tmp, ".github/workflows/_execute-agent.yml"));
  assert.throws(() => computeReviewContractDigest(tmp), /Missing review capability contract file/u);
});

test("every run-automation-script operation resolves to its script module", async () => {
  const { readScriptOperationModules } = await import("./review-contract-closure.mjs");
  const { OPERATIONS } = await loadEsm(".github/actions/run-automation-script/dispatch.mjs");
  const modules = readScriptOperationModules(REPO_ROOT);
  assert.deepEqual(new Set(modules.keys()), new Set(Object.keys(OPERATIONS)));
  for (const file of modules.values()) assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), file);
});
