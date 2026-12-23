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

test("the reusable takes only runner, paths, fail-on-severity, require-lockfile and validate-workflow-schemas, and grants contents: read", () => {
  const inputs = workflow.on.workflow_call.inputs;
  assert.deepEqual(Object.keys(inputs), [
    "runner",
    "paths",
    "fail-on-severity",
    "require-lockfile",
    "validate-workflow-schemas",
  ]);
  assert.equal(inputs.runner.default, "ubuntu-24.04");
  assert.equal(inputs.paths.default, ".");
  assert.equal(action.inputs.paths.default, inputs.paths.default);
  assert.equal(inputs["fail-on-severity"].default, "low");
  assert.equal(inputs["require-lockfile"].default, "when-eligible");
  assert.equal(inputs["validate-workflow-schemas"].default, "true");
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

    const githubAppOverlay = path.join(checkout, "github-app-overlay.yaml");
    fs.writeFileSync(
      githubAppOverlay,
      "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml:185\n",
    );
    const mergedGithubApp = runStep(resolveEntry, {
      CALLER_CONFIG: githubAppOverlay,
      STANDARDS_CHECKOUT: checkout,
    });
    assert.equal(mergedGithubApp.status, 0, mergedGithubApp.log);
    assert.match(
      mergedGithubApp.log,
      /merged overlay onto \.github\/zizmor\.yml/u,
    );

    const unpinnedGithubAppOverlay = path.join(
      checkout,
      "unpinned-github-app.yaml",
    );
    fs.writeFileSync(
      unpinnedGithubAppOverlay,
      "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml\n",
    );
    const rejectedUnpinned = runStep(resolveEntry, {
      CALLER_CONFIG: unpinnedGithubAppOverlay,
      STANDARDS_CHECKOUT: checkout,
    });
    assert.notEqual(rejectedUnpinned.status, 0);
    assert.match(rejectedUnpinned.log, /line-pinned/u);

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

test("when caller config is the base config, .github/zizmor-local.yaml is read from base ref and merged onto standards", () => {
  const basePolicy =
    'rules:\n  unpinned-uses:\n    config:\n      policies:\n        "*": hash-pin\n';
  const baseLocalOverlay =
    "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml:185\n";
  const headLocalOverlay =
    "rules:\n  github-app:\n    ignore:\n      - tampered.yml:999\n";

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zizmor-local-overlay-"));
  try {
    const standardsCheckout = path.join(root, "standards");
    fs.mkdirSync(path.join(standardsCheckout, ".github"), { recursive: true });
    fs.writeFileSync(
      path.join(standardsCheckout, ".github", "zizmor.yaml"),
      basePolicy,
    );

    const nonPrWs = path.join(root, "non-pr");
    const nonPrTmp = path.join(root, "non-pr-tmp");
    fs.mkdirSync(path.join(nonPrWs, ".github"), { recursive: true });
    fs.mkdirSync(nonPrTmp, { recursive: true });
    fs.writeFileSync(path.join(nonPrWs, ".github", "zizmor.yaml"), basePolicy);
    fs.writeFileSync(
      path.join(nonPrWs, ".github", "zizmor-local.yaml"),
      baseLocalOverlay,
    );

    const foundNonPr = runStep(
      { run: `bash "${resolveConfigScriptPath}"` },
      {
        RUNNER_TEMP: nonPrTmp,
        BASE_SHA: "",
        REPOSITORY: "melodic-software/standards",
        GH_TOKEN: "unused",
      },
      nonPrWs,
    );
    assert.equal(foundNonPr.status, 0, foundNonPr.log);
    assert.equal(foundNonPr.outputs.file, ".github/zizmor.yaml");
    assert.equal(
      foundNonPr.outputs["local-overlay"],
      ".github/zizmor-local.yaml",
    );

    const resolvedNonPr = runStep(
      { run: `bash "${resolveEffectiveScriptPath}"` },
      {
        RUNNER_TEMP: nonPrTmp,
        CALLER_CONFIG: foundNonPr.outputs.file,
        STANDARDS_CHECKOUT: standardsCheckout,
      },
      nonPrWs,
    );
    assert.equal(resolvedNonPr.status, 0, resolvedNonPr.log);
    assert.match(
      resolvedNonPr.log,
      /merged local overlay onto \.github\/zizmor\.yaml/u,
    );
    const mergedNonPr = fs.readFileSync(resolvedNonPr.outputs.config, "utf8");
    assert.match(mergedNonPr, /^ {2}unpinned-uses:/mu);
    assert.match(
      mergedNonPr,
      /^ {2}github-app:\n {4}ignore:\n {6}- sync-standards\.yml:185$/mu,
    );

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

    const prWs = path.join(root, "pr-base-local");
    const prTmp = path.join(root, "pr-tmp");
    fs.mkdirSync(path.join(prWs, ".github"), { recursive: true });
    fs.mkdirSync(prTmp, { recursive: true });
    git(prWs, "init", "-q");
    fs.writeFileSync(path.join(prWs, ".github", "zizmor.yaml"), basePolicy);
    fs.writeFileSync(
      path.join(prWs, ".github", "zizmor-local.yaml"),
      baseLocalOverlay,
    );
    git(prWs, "add", "-A");
    git(prWs, "commit", "-q", "-m", "base");
    const baseSha = git(prWs, "rev-parse", "HEAD");
    fs.writeFileSync(
      path.join(prWs, ".github", "zizmor-local.yaml"),
      headLocalOverlay,
    );
    git(prWs, "add", "-A");
    git(prWs, "commit", "-q", "-m", "head");
    const headSha = git(prWs, "rev-parse", "HEAD");
    const tree = git(prWs, "rev-parse", "HEAD^{tree}");
    const mergeSha = git(
      prWs,
      "commit-tree",
      tree,
      "-p",
      baseSha,
      "-p",
      headSha,
      "-m",
      "merge",
    );
    git(prWs, "checkout", "-q", "--detach", mergeSha);

    const foundPr = runStep(
      { run: `bash "${resolveConfigScriptPath}"` },
      {
        RUNNER_TEMP: prTmp,
        BASE_SHA: baseSha,
        REPOSITORY: "melodic-software/standards",
        GH_TOKEN: "unused",
      },
      prWs,
    );
    assert.equal(foundPr.status, 0, foundPr.log);
    const resolvedPr = runStep(
      { run: `bash "${resolveEffectiveScriptPath}"` },
      {
        RUNNER_TEMP: prTmp,
        CALLER_CONFIG: foundPr.outputs.file,
        STANDARDS_CHECKOUT: standardsCheckout,
      },
      prWs,
    );
    assert.equal(resolvedPr.status, 0, resolvedPr.log);
    const mergedPr = fs.readFileSync(resolvedPr.outputs.config, "utf8");
    assert.match(mergedPr, /sync-standards\.yml:185/u);
    assert.doesNotMatch(mergedPr, /tampered\.yml:999/u);

    const prAddedWs = path.join(root, "pr-added-local");
    const prAddedTmp = path.join(root, "pr-added-tmp");
    fs.mkdirSync(path.join(prAddedWs, ".github"), { recursive: true });
    fs.mkdirSync(prAddedTmp, { recursive: true });
    git(prAddedWs, "init", "-q");
    fs.writeFileSync(
      path.join(prAddedWs, ".github", "zizmor.yaml"),
      basePolicy,
    );
    git(prAddedWs, "add", "-A");
    git(prAddedWs, "commit", "-q", "-m", "base");
    const baseSha2 = git(prAddedWs, "rev-parse", "HEAD");
    fs.writeFileSync(
      path.join(prAddedWs, ".github", "zizmor-local.yaml"),
      headLocalOverlay,
    );
    git(prAddedWs, "add", "-A");
    git(prAddedWs, "commit", "-q", "-m", "head");
    const headSha2 = git(prAddedWs, "rev-parse", "HEAD");
    const tree2 = git(prAddedWs, "rev-parse", "HEAD^{tree}");
    const mergeSha2 = git(
      prAddedWs,
      "commit-tree",
      tree2,
      "-p",
      baseSha2,
      "-p",
      headSha2,
      "-m",
      "merge",
    );
    git(prAddedWs, "checkout", "-q", "--detach", mergeSha2);

    const foundPrAdded = runStep(
      { run: `bash "${resolveConfigScriptPath}"` },
      {
        RUNNER_TEMP: prAddedTmp,
        BASE_SHA: baseSha2,
        REPOSITORY: "melodic-software/standards",
        GH_TOKEN: "unused",
      },
      prAddedWs,
    );
    assert.equal(foundPrAdded.status, 0, foundPrAdded.log);
    assert.equal(foundPrAdded.outputs["local-overlay"], "");
    const resolvedPrAdded = runStep(
      { run: `bash "${resolveEffectiveScriptPath}"` },
      {
        RUNNER_TEMP: prAddedTmp,
        CALLER_CONFIG: foundPrAdded.outputs.file,
        STANDARDS_CHECKOUT: standardsCheckout,
      },
      prAddedWs,
    );
    assert.equal(resolvedPrAdded.status, 0, resolvedPrAdded.log);
    assert.equal(resolvedPrAdded.outputs.config, foundPrAdded.outputs.file);
    assert.doesNotMatch(
      fs.readFileSync(resolvedPrAdded.outputs.config, "utf8"),
      /tampered\.yml:999/u,
    );

    const directTmp = path.join(root, "direct-tmp");
    fs.mkdirSync(directTmp, { recursive: true });
    const resolvedDirect = runStep(
      { run: `bash "${resolveEffectiveScriptPath}"` },
      {
        RUNNER_TEMP: directTmp,
        CALLER_CONFIG: foundPrAdded.outputs.file,
        STANDARDS_CHECKOUT: standardsCheckout,
      },
      prAddedWs,
    );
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
  assert.match(auditWorkflow, /\bvalidate-workflow-schemas:/u);
  assert.doesNotMatch(auditWorkflow, /upload-sarif|security-events/u);
  assert.match(osvWorkflow, /\brunner:/u);
  assert.doesNotMatch(osvWorkflow, /\bdocker\b/u);
});
