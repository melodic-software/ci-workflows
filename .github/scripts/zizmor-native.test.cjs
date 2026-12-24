"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { evaluate } = require("./actions-expression.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const repositoryRoot = path.join(__dirname, "..", "..");
const read = (...segments) => fs.readFileSync(path.join(repositoryRoot, ...segments), "utf8");
const workflow = parseWorkflow(read(".github", "workflows", "pr-audit-workflows.yml"));
const action = parseWorkflow(read(".github", "actions", "zizmor", "action.yml"));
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

test("the reusable takes only paths, fail-on-severity, require-lockfile and validate-workflow-schemas, and grants contents: read", () => {
  const inputs = workflow.on.workflow_call.inputs;
  assert.deepEqual(Object.keys(inputs), [
    "paths",
    "fail-on-severity",
    "require-lockfile",
    "validate-workflow-schemas",
  ]);
  assert.equal(inputs.paths.default, ".");
  assert.equal(action.inputs.paths.default, inputs.paths.default);
  assert.equal(inputs["fail-on-severity"].default, "low");
  assert.equal(inputs["require-lockfile"].default, "when-eligible");
  assert.equal(inputs["validate-workflow-schemas"].default, "true");
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs.zizmor.permissions, { contents: "read" });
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
    "options-json": `\${{ format('{{"fail-on-severity":{0},"config":{1},"degraded-fails":{2}}}', toJSON(inputs.fail-on-severity), toJSON(steps.resolve.outputs.config), toJSON(github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository)) }}`,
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

  const pinned = execFileSync("git", ["grep", "-n", "-F", String(version.default), "--", "."], {
    cwd: repositoryRoot,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)
    .filter((line) => !line.startsWith(".github/actions/zizmor/fixtures/"));
  assert.deepEqual(
    pinned.map((line) => line.split(":")[0]),
    [".github/actions/zizmor/action.yml"],
    `the zizmor version ${version.default} is copied outside the action:\n${pinned.join("\n")}`,
  );
});

test("install-only installs zizmor without auditing a file", () => {
  const defaults = Object.fromEntries(
    Object.entries(action.inputs).map(([name, input]) => [name, String(input.default)]),
  );
  const cache = {
    outputs: { "should-restore": "true", "should-save": "true" },
  };
  const stepsWith = (given) =>
    action.runs.steps
      .filter(
        (entry) =>
          entry.if === undefined ||
          evaluate(entry.if, {
            inputs: {
              ...defaults,
              "options-json": '{"persona":"regular"}',
              ...given,
            },
            steps: { "zizmor-local": cache, "zizmor-cache": { outputs: {} } },
          }),
      )
      .map(({ name }) => name);
  const installSteps = [
    "Check local zizmor release asset",
    "Restore zizmor release asset",
    "Install zizmor",
    "Save zizmor release asset",
  ];
  assert.deepEqual(stepsWith({ "install-only": "true" }), installSteps);
  assert.deepEqual(stepsWith({}), [
    ...installSteps,
    "Ensure Node",
    "Run zizmor",
    "Check the review workflow's trigger",
  ]);
});

function runScript(script, env, cwd) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zizmor-step-"));
  try {
    fs.mkdirSync(path.join(root, "tmp"));
    const output = path.join(root, "github-output");
    fs.writeFileSync(output, "");
    const result = spawnSync("bash", [script], {
      cwd: cwd ?? root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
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
  const own = runScript(resolveEffectiveScriptPath, {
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
    const fallback = runScript(resolveEffectiveScriptPath, {
      CALLER_CONFIG: "",
      STANDARDS_CHECKOUT: checkout,
    });
    assert.equal(fallback.status, 0, fallback.log);
    assert.equal(fallback.outputs.config, path.join(checkout, ".github", "zizmor.yml"));

    const resolveOverlay = (name, text) => {
      const file = path.join(checkout, name);
      fs.writeFileSync(file, text);
      return runScript(resolveEffectiveScriptPath, {
        CALLER_CONFIG: file,
        STANDARDS_CHECKOUT: checkout,
      });
    };
    const merged = resolveOverlay(
      "caller-overlay.yaml",
      "rules:\n  dangerous-triggers:\n    ignore:\n      - on-pull-request-review.yml\n",
    );
    assert.equal(merged.status, 0, merged.log);
    assert.match(merged.log, /merged overlay onto \.github\/zizmor\.yml/u);

    const rejected = resolveOverlay(
      "bad-overlay.yaml",
      "rules:\n  dangerous-triggers:\n    disable: true\n",
    );
    assert.notEqual(rejected.status, 0);

    const mergedGithubApp = resolveOverlay(
      "github-app-overlay.yaml",
      "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml:185\n",
    );
    assert.equal(mergedGithubApp.status, 0, mergedGithubApp.log);
    assert.match(mergedGithubApp.log, /merged overlay onto \.github\/zizmor\.yml/u);

    const rejectedUnpinned = resolveOverlay(
      "unpinned-github-app.yaml",
      "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml\n",
    );
    assert.notEqual(rejectedUnpinned.status, 0);
    assert.match(rejectedUnpinned.log, /line-pinned/u);

    fs.rmSync(path.join(checkout, ".github", "zizmor.yml"));
    const missing = runScript(resolveEffectiveScriptPath, {
      CALLER_CONFIG: "",
      STANDARDS_CHECKOUT: checkout,
    });
    assert.equal(missing.status, 2);
    assert.equal(missing.outputs.config, undefined);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

test("when caller config is the base config, .github/zizmor-local.yaml is read from base ref and merged onto standards", () => {
  const basePolicy =
    'rules:\n  unpinned-uses:\n    config:\n      policies:\n        "*": hash-pin\n';
  const baseLocalOverlay = "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml:185\n";
  const headLocalOverlay = "rules:\n  github-app:\n    ignore:\n      - tampered.yml:999\n";

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zizmor-local-overlay-"));
  try {
    const standardsCheckout = path.join(root, "standards");
    fs.mkdirSync(path.join(standardsCheckout, ".github"), { recursive: true });
    fs.writeFileSync(path.join(standardsCheckout, ".github", "zizmor.yaml"), basePolicy);

    const find = (cwd, temp, baseSha) =>
      runScript(
        resolveConfigScriptPath,
        {
          RUNNER_TEMP: temp,
          BASE_SHA: baseSha,
          REPOSITORY: "melodic-software/standards",
          GH_TOKEN: "unused",
        },
        cwd,
      );
    const resolve = (cwd, temp, callerConfig) =>
      runScript(
        resolveEffectiveScriptPath,
        {
          RUNNER_TEMP: temp,
          CALLER_CONFIG: callerConfig,
          STANDARDS_CHECKOUT: standardsCheckout,
        },
        cwd,
      );

    const nonPrWs = path.join(root, "non-pr");
    const nonPrTmp = path.join(root, "non-pr-tmp");
    fs.mkdirSync(path.join(nonPrWs, ".github"), { recursive: true });
    fs.mkdirSync(nonPrTmp, { recursive: true });
    fs.writeFileSync(path.join(nonPrWs, ".github", "zizmor.yaml"), basePolicy);
    fs.writeFileSync(path.join(nonPrWs, ".github", "zizmor-local.yaml"), baseLocalOverlay);

    const foundNonPr = find(nonPrWs, nonPrTmp, "");
    assert.equal(foundNonPr.status, 0, foundNonPr.log);
    assert.equal(foundNonPr.outputs.file, ".github/zizmor.yaml");
    assert.equal(foundNonPr.outputs["local-overlay"], ".github/zizmor-local.yaml");

    const resolvedNonPr = resolve(nonPrWs, nonPrTmp, foundNonPr.outputs.file);
    assert.equal(resolvedNonPr.status, 0, resolvedNonPr.log);
    assert.match(resolvedNonPr.log, /merged local overlay onto \.github\/zizmor\.yaml/u);
    const mergedNonPr = fs.readFileSync(resolvedNonPr.outputs.config, "utf8");
    assert.match(mergedNonPr, /^ {2}unpinned-uses:/mu);
    assert.match(mergedNonPr, /^ {2}github-app:\n {4}ignore:\n {6}- sync-standards\.yml:185$/mu);

    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    };
    const git = (cwd, ...args) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: gitEnv,
      }).trim();

    const mergeCheckout = (name, baseFiles, headFiles) => {
      const cwd = path.join(root, name);
      const temp = path.join(root, `${name}-tmp`);
      fs.mkdirSync(path.join(cwd, ".github"), { recursive: true });
      fs.mkdirSync(temp);
      const commit = (files, message) => {
        for (const [file, text] of Object.entries(files)) {
          fs.writeFileSync(path.join(cwd, ".github", file), text);
        }
        git(cwd, "add", "-A");
        git(cwd, "commit", "-q", "-m", message);
        return git(cwd, "rev-parse", "HEAD");
      };
      git(cwd, "init", "-q");
      const baseSha = commit(baseFiles, "base");
      const headSha = commit(headFiles, "head");
      const tree = git(cwd, "rev-parse", "HEAD^{tree}");
      const parents = ["-p", baseSha, "-p", headSha];
      const mergeSha = git(cwd, "commit-tree", tree, ...parents, "-m", "merge");
      git(cwd, "checkout", "-q", "--detach", mergeSha);
      return { cwd, temp, baseSha };
    };

    const pr = mergeCheckout(
      "pr-base-local",
      { "zizmor.yaml": basePolicy, "zizmor-local.yaml": baseLocalOverlay },
      { "zizmor-local.yaml": headLocalOverlay },
    );
    const foundPr = find(pr.cwd, pr.temp, pr.baseSha);
    assert.equal(foundPr.status, 0, foundPr.log);
    const resolvedPr = resolve(pr.cwd, pr.temp, foundPr.outputs.file);
    assert.equal(resolvedPr.status, 0, resolvedPr.log);
    const mergedPr = fs.readFileSync(resolvedPr.outputs.config, "utf8");
    assert.match(mergedPr, /sync-standards\.yml:185/u);
    assert.doesNotMatch(mergedPr, /tampered\.yml:999/u);

    const prAdded = mergeCheckout(
      "pr-added-local",
      { "zizmor.yaml": basePolicy },
      { "zizmor-local.yaml": headLocalOverlay },
    );
    const foundPrAdded = find(prAdded.cwd, prAdded.temp, prAdded.baseSha);
    assert.equal(foundPrAdded.status, 0, foundPrAdded.log);
    assert.equal(foundPrAdded.outputs["local-overlay"], "");
    const resolvedPrAdded = resolve(prAdded.cwd, prAdded.temp, foundPrAdded.outputs.file);
    assert.equal(resolvedPrAdded.status, 0, resolvedPrAdded.log);
    assert.equal(resolvedPrAdded.outputs.config, foundPrAdded.outputs.file);
    assert.doesNotMatch(
      fs.readFileSync(resolvedPrAdded.outputs.config, "utf8"),
      /tampered\.yml:999/u,
    );

    const directTmp = path.join(root, "direct-tmp");
    fs.mkdirSync(directTmp, { recursive: true });
    const resolvedDirect = resolve(prAdded.cwd, directTmp, foundPrAdded.outputs.file);
    assert.equal(resolvedDirect.status, 0, resolvedDirect.log);
    assert.equal(resolvedDirect.outputs.config, foundPrAdded.outputs.file);
    assert.doesNotMatch(
      fs.readFileSync(resolvedDirect.outputs.config, "utf8"),
      /tampered\.yml:999/u,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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
    `\${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}`,
  );
  const resolve = step("resolve");
  assert.equal(resolve.uses, "$/.github/actions/resolve-zizmor-config");
  assert.equal(resolve.with["caller-config"], `\${{ steps.config.outputs.file }}`);
  assert.equal(resolve.with["standards-checkout"], `\${{ steps.standards.outputs.path }}`);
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
    const result = runScript(
      resolveConfigScriptPath,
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
    const text = file ? fs.readFileSync(path.resolve(workspace, file), "utf8") : null;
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

test("this repository audits .github inside run-checks, since fixtures/ fail --strict-collection", () => {
  const ci = parseWorkflow(read(".github", "workflows", "pr-require-checks.yml"));
  const { permissions, with: inputs } = ci.jobs["pr-run-checks"];
  assert.equal(String(inputs["run-zizmor"]), "true");
  assert.equal(JSON.parse(inputs["options-json"])["zizmor-paths"], ".github");
  assert.deepEqual(permissions, { contents: "read", "pull-requests": "read" });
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
  assert.equal(fs.existsSync(path.join(__dirname, "zizmor-sarif-guard.sh")), false);
  assert.equal(fs.existsSync(path.join(__dirname, "render-zizmor-sarif-guard.cjs")), false);
});

test("workflows and actions uphold the native zizmor and OSV contracts", () => {
  const zizmorAction = read(".github", "actions", "zizmor", "action.yml");
  const zizmorRun = read(".github", "actions", "zizmor", "run.sh");
  const auditWorkflow = read(".github", "workflows", "pr-audit-workflows.yml");
  const osvWorkflow = read(".github", "workflows", "pr-scan-dependencies.yml");
  assert.match(zizmorAction, /sha256:/u);
  assert.match(zizmorAction, /install-release\.sh/u);
  assert.doesNotMatch(zizmorRun, /\bdocker\b/u);
  assert.match(auditWorkflow, /\bvalidate-workflow-schemas:/u);
  assert.doesNotMatch(auditWorkflow, /upload-sarif|security-events/u);
  assert.doesNotMatch(osvWorkflow, /\bdocker\b/u);
});
