"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const repositoryRoot = path.join(__dirname, "..", "..");
const read = (...segments) =>
  fs.readFileSync(path.join(repositoryRoot, ...segments), "utf8");
const workflow = parseWorkflow(
  read(".github", "workflows", "pr-audit-workflows.yml"),
);
const action = parseWorkflow(
  read(".github", "actions", "zizmor", "action.yml"),
);
const resolveConfigScriptPath = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "resolve-zizmor-config",
  "find-caller-config.sh",
);
const resolveEffectiveScriptPath = path.join(
  repositoryRoot,
  ".github",
  "actions",
  "resolve-zizmor-config",
  "resolve-effective-config.sh",
);
const resolveConfigScript = read(
  ".github",
  "actions",
  "resolve-zizmor-config",
  "find-caller-config.sh",
);
const steps = workflow.jobs.zizmor.steps;
const step = (id) => steps.find((entry) => entry?.id === id);

test("the reusable takes only runner, paths, fail-on-severity and require-lockfile, and grants contents: read", () => {
  const inputs = workflow.on.workflow_call.inputs;
  assert.deepEqual(Object.keys(inputs), [
    "runner",
    "paths",
    "fail-on-severity",
    "require-lockfile",
  ]);
  assert.equal(inputs.runner.default, "ubuntu-24.04");
  assert.equal(inputs.paths.default, ".github/workflows .github/actions");
  assert.equal(inputs["fail-on-severity"].default, "low");
  assert.equal(inputs["require-lockfile"].default, "false");
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs.zizmor.permissions, { contents: "read" });
  assert.equal(workflow.jobs.zizmor["runs-on"], `\${{ inputs.runner }}`);
  assert.equal(step("checkout").with["persist-credentials"], false);
});

test("the reusable runs zizmor once, through the zizmor action, with no SARIF path", () => {
  const zizmorSteps = steps.filter(
    (entry) => String(entry?.uses ?? "") === "$/.github/actions/zizmor",
  );
  assert.deepEqual(
    zizmorSteps.map((entry) => entry.uses),
    ["$/.github/actions/zizmor"],
  );
  assert.deepEqual(step("zizmor").with, {
    paths: `\${{ inputs.paths }}`,
    "fail-on-severity": `\${{ inputs.fail-on-severity }}`,
    config: `\${{ steps.resolve.outputs.config }}`,
    "degraded-fails": `\${{ github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository }}`,
  });
  for (const entry of steps) {
    assert.doesNotMatch(String(entry?.uses ?? ""), /upload-sarif/u);
    assert.doesNotMatch(String(entry?.run ?? ""), /sarif/iu);
  }
});

test("the zizmor version and its sha256 live only in the action's input defaults", () => {
  const { version, sha256 } = action.inputs;
  assert.match(String(version.default), /^\d+\.\d+\.\d+$/u);
  assert.match(sha256.default, /^[0-9a-f]{64}$/u);
  const install = action.runs.steps.find((entry) => entry?.id === "install");
  assert.equal(
    install.env.URL,
    `https://github.com/zizmorcore/zizmor/releases/download/v\${{ inputs.version }}/zizmor-x86_64-unknown-linux-gnu.tar.gz`,
  );
  assert.equal(install.env.SHA256, `\${{ inputs.sha256 }}`);

  const pinned = execFileSync(
    "git",
    ["grep", "-n", "-F", String(version.default), "--", "."],
    { cwd: repositoryRoot, encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean)
    .filter((line) => !line.startsWith(".github/actions/zizmor/fixtures/"));
  assert.deepEqual(
    pinned.map((line) => line.split(":")[0]),
    [".github/actions/zizmor/action.yml"],
    `the zizmor version ${version.default} is copied outside the action:\n${pinned.join("\n")}`,
  );
});

function runStep(entry, env, cwd) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zizmor-step-"));
  try {
    fs.mkdirSync(path.join(root, "tmp"));
    const output = path.join(root, "github-output");
    fs.writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", entry.run], {
      cwd: cwd ?? root,
      encoding: "utf8",
      env: {
        PATH: env.PATH ?? process.env.PATH,
        RUNNER_TEMP: path.join(root, "tmp"),
        GITHUB_OUTPUT: output,
        ...env,
      },
    });
    const outputs = Object.fromEntries(
      fs
        .readFileSync(output, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(/=(.*)/su).slice(0, 2)),
    );
    return {
      status: result.status,
      outputs,
      log: result.stdout + result.stderr,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the caller's config found, else standards', becomes the action's config, and overlays merge cleanly", () => {
  const resolveEntry = { run: `bash "${resolveEffectiveScriptPath}"` };
  const own = runStep(resolveEntry, {
    CALLER_CONFIG: "/base/zizmor.yml",
    STANDARDS_CHECKOUT: "",
  });
  assert.equal(own.status, 0, own.log);
  assert.equal(own.outputs.config, "/base/zizmor.yml");

  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), "zizmor-standards-"));
  try {
    fs.mkdirSync(path.join(checkout, ".github"));
    fs.writeFileSync(
      path.join(checkout, ".github", "zizmor.yml"),
      'rules:\n  unpinned-uses:\n    config:\n      policies:\n        "*": hash-pin\n',
    );
    const fallback = runStep(resolveEntry, {
      CALLER_CONFIG: "",
      STANDARDS_CHECKOUT: checkout,
    });
    assert.equal(fallback.status, 0, fallback.log);
    assert.equal(
      fallback.outputs.config,
      path.join(checkout, ".github", "zizmor.yml"),
    );

    const overlayFile = path.join(checkout, "caller-overlay.yaml");
    fs.writeFileSync(
      overlayFile,
      "rules:\n  dangerous-triggers:\n    ignore:\n      - on-pull-request-review.yml\n",
    );
    const merged = runStep(resolveEntry, {
      CALLER_CONFIG: overlayFile,
      STANDARDS_CHECKOUT: checkout,
    });
    assert.equal(merged.status, 0, merged.log);
    assert.match(merged.log, /merged overlay onto \.github\/zizmor\.yml/u);

    const badOverlay = path.join(checkout, "bad-overlay.yaml");
    fs.writeFileSync(
      badOverlay,
      "rules:\n  dangerous-triggers:\n    disable: true\n",
    );
    const rejected = runStep(resolveEntry, {
      CALLER_CONFIG: badOverlay,
      STANDARDS_CHECKOUT: checkout,
    });
    assert.notEqual(rejected.status, 0);

    fs.rmSync(path.join(checkout, ".github", "zizmor.yml"));
    const missing = runStep(resolveEntry, {
      CALLER_CONFIG: "",
      STANDARDS_CHECKOUT: checkout,
    });
    assert.equal(missing.status, 2);
    assert.equal(missing.outputs.config, undefined);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

test("resolve-zizmor-config resolves caller config and merges overlays onto standards", () => {
  const find = step("config");
  assert.equal(find.uses, "$/.github/actions/resolve-zizmor-config");
  for (const candidate of [
    ".github/zizmor.yml",
    ".github/zizmor.yaml",
    "zizmor.yml",
    "zizmor.yaml",
  ]) {
    assert.ok(resolveConfigScript.includes(candidate), candidate);
  }
  const standards = step("standards");
  assert.equal(standards.uses, "$/.github/actions/download-standards");
  assert.equal(
    find.with["base-sha"],
    `\${{ github.event.pull_request.base.sha }}`,
  );
  const resolve = step("resolve");
  assert.equal(resolve.uses, "$/.github/actions/resolve-zizmor-config");
  assert.equal(
    resolve.with["caller-config"],
    `\${{ steps.config.outputs.file }}`,
  );
  assert.equal(
    resolve.with["standards-checkout"],
    `\${{ steps.standards.outputs.path }}`,
  );
  assert.ok(steps.indexOf(find) < steps.indexOf(standards));
  assert.ok(steps.indexOf(standards) < steps.indexOf(resolve));
  assert.ok(steps.indexOf(resolve) < steps.indexOf(step("zizmor")));
});

function findConfig({ baseSha, base = {}, head = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zizmor-config-"));
  try {
    const bin = path.join(root, "bin");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(bin);
    fs.mkdirSync(workspace);
    fs.mkdirSync(path.join(root, "tmp"));
    for (const [file, text] of Object.entries(head)) {
      fs.mkdirSync(path.dirname(path.join(workspace, file)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(workspace, file), text);
    }
    fs.writeFileSync(path.join(root, "base.json"), JSON.stringify(base));
    fs.writeFileSync(
      path.join(bin, "gh"),
      `#!/usr/bin/env node
const base = require(${JSON.stringify(path.join(root, "base.json"))});
const url = process.argv[process.argv.length - 1];
const [, file, ref] = url.match(/contents\\/(.+)\\?ref=(.+)$/u);
if (ref !== ${JSON.stringify(baseSha ?? "")}) { console.error("wrong ref " + ref); process.exit(1); }
const entry = base[file];
if (entry === undefined) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
if (typeof entry === "number") { console.error("gh: Server Error (HTTP " + entry + ")"); process.exit(1); }
process.stdout.write(entry);
`,
      { mode: 0o755 },
    );
    const result = runStep(
      { run: `bash "${resolveConfigScriptPath}"` },
      {
        PATH: `${bin}:${process.env.PATH}`,
        RUNNER_TEMP: path.join(root, "tmp"),
        BASE_SHA: baseSha ?? "",
        REPOSITORY: "o/r",
        GH_TOKEN: "token",
      },
      workspace,
    );
    const file = result.outputs.file;
    const text = file
      ? fs.readFileSync(path.resolve(workspace, file), "utf8")
      : null;
    return { status: result.status, file, text, stderr: result.log };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("a pull request's own config comes from its base, never its head", () => {
  const sha = "b".repeat(40);
  const added = findConfig({
    baseSha: sha,
    head: { ".github/zizmor.yml": "rules: {} # added by the head\n" },
  });
  assert.equal(added.status, 0, added.stderr);
  assert.equal(added.file, "");

  const edited = findConfig({
    baseSha: sha,
    base: { "zizmor.yaml": "rules: base\n" },
    head: { "zizmor.yaml": "rules: head\n" },
  });
  assert.equal(edited.status, 0);
  assert.equal(edited.text, "rules: base\n");

  const broken = findConfig({
    baseSha: sha,
    base: { ".github/zizmor.yml": 500 },
  });
  assert.equal(broken.status, 2);
});

test("outside a pull request the checkout's own config applies", () => {
  const own = findConfig({ head: { ".github/zizmor.yaml": "rules: own\n" } });
  assert.equal(own.status, 0);
  assert.equal(own.file, ".github/zizmor.yaml");
  assert.equal(findConfig({}).file, "");
});

test("the pr-require-checks.yml zizmor gate is as wide as the lane's audit scope", () => {
  const ci = read(".github", "workflows", "pr-require-checks.yml");
  const filter = ci
    .slice(ci.indexOf("\n            zizmor:\n"))
    .split(/\n {12}[#\w]/u)[1];

  assert.match(
    ci,
    /uses: \$\/\.github\/workflows\/pr-audit-workflows\.yml\n {4}with:\n {6}paths: \.github\n/u,
    "the zizmor lane is expected to audit .github (fixtures/ fail --strict-collection)",
  );
  assert.match(
    filter ?? "",
    /^ {14}\*\*\/action\.yml$/mu,
    "the gate must cover every composite action the lane audits",
  );
});

test("no caller job in this repository grants the removed SARIF permission", () => {
  const ci = parseWorkflow(
    read(".github", "workflows", "pr-require-checks.yml"),
  );
  assert.deepEqual(ci.jobs["pr-audit-workflows"].permissions, {
    contents: "read",
  });
});

test("the reusable pins checkout by SHA and lets no zizmor step pass on error", () => {
  const text = read(".github", "workflows", "pr-audit-workflows.yml");
  assert.match(text, /uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/u);
  for (const entry of [...steps, ...action.runs.steps]) {
    assert.equal(entry?.["continue-on-error"], undefined, entry?.name);
  }
});

test("zizmor no longer bundles a generated SARIF guard", () => {
  const text = read(".github", "workflows", "pr-audit-workflows.yml");
  assert.doesNotMatch(text, /BEGIN GENERATED ZIZMOR SARIF GUARD/u);
  assert.doesNotMatch(text, /zizmor-sarif-guard\.sh/u);
  assert.equal(
    fs.existsSync(path.join(__dirname, "zizmor-sarif-guard.sh")),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(__dirname, "render-zizmor-sarif-guard.cjs")),
    false,
  );
});

test("workflows and actions uphold the native zizmor and OSV contracts", () => {
  const zizmorAction = read(".github", "actions", "zizmor", "action.yml");
  const zizmorRun = read(".github", "actions", "zizmor", "run.sh");
  const auditWorkflow = read(".github", "workflows", "pr-audit-workflows.yml");
  const osvWorkflow = read(".github", "workflows", "pr-scan-dependencies.yml");
  assert.match(zizmorAction, /sha256:/u);
  assert.match(zizmorAction, /install-release\.sh/u);
  assert.doesNotMatch(zizmorRun, /\bdocker\b/u);
  assert.match(auditWorkflow, /\brunner:/u);
  assert.doesNotMatch(auditWorkflow, /upload-sarif|security-events/u);
  assert.match(osvWorkflow, /\brunner:/u);
  assert.doesNotMatch(osvWorkflow, /\bdocker\b/u);
});
