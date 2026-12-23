"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTIONS_DIR = path.join(REPO_ROOT, ".github", "actions");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const REVIEW_PROMPTS_DIR = path.join(
  REPO_ROOT,
  "packages",
  "automation-core",
  "src",
  "capabilities",
  "pull-request-review",
);
const COLLECT_CLI = path.join(
  ACTIONS_DIR,
  "collect-review-standards",
  "collect.mjs",
);
const NAMED_SH = path.join(ACTIONS_DIR, "download-standards", "named.sh");

async function loadModule(filePath) {
  return import(pathToFileURL(filePath).href);
}

function readYaml(filePath) {
  return parseWorkflow(fs.readFileSync(filePath, "utf8"));
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function parseGithubOutputs(filePath) {
  const outputs = {};
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/u)) {
    if (line.length === 0) continue;
    const eqIndex = line.indexOf("=");
    assert.ok(eqIndex > 0, `invalid GITHUB_OUTPUT line: ${line}`);
    outputs[line.slice(0, eqIndex)] = line.slice(eqIndex + 1);
  }
  return outputs;
}

function runCollectCli(subcommand, { cwd, env }) {
  return spawnSync(process.execPath, [COLLECT_CLI, subcommand], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("review-pull-request.yml wires collect-review-standards fail-closed before uploads and preserves sandboxing", () => {
  const workflow = readYaml(
    path.join(WORKFLOWS_DIR, "review-pull-request.yml"),
  );
  assert.equal(
    workflow.jobs["resolve-pr-context"].uses,
    "$/" + ".github/workflows/_resolve-pr-context.yml",
  );
  const resolveWorkflow = readYaml(
    path.join(WORKFLOWS_DIR, "_resolve-pr-context.yml"),
  );
  const publishContextAction = readYaml(
    path.join(ACTIONS_DIR, "publish-pr-context", "action.yml"),
  );
  const action = readYaml(
    path.join(ACTIONS_DIR, "collect-review-standards", "action.yml"),
  );

  const publishStep = resolveWorkflow.jobs["resolve-pr-context"].steps.find(
    (step) => step.uses === "$/.github/actions/publish-pr-context",
  );
  assert.ok(
    publishStep,
    "_resolve-pr-context must invoke $/.github/actions/publish-pr-context",
  );
  assert.equal(
    publishStep.with?.["is-dependabot"],
    `\${{ steps.fetch.outputs.is-dependabot }}`,
  );
  assert.equal(
    publishStep.with?.["all-ai-disabled"],
    `\${{ steps.cred.outputs.all-ai-disabled }}`,
  );

  const steps = publishContextAction.runs.steps;
  const standardsIdx = steps.findIndex(
    (step) => step.uses === "$/.github/actions/collect-review-standards",
  );
  assert.ok(
    standardsIdx >= 0,
    "publish-pr-context must invoke $/.github/actions/collect-review-standards",
  );
  const standardsStep = steps[standardsIdx];
  assert.equal(standardsStep.id, "standards");
  assert.match(
    String(standardsStep.if ?? ""),
    /inputs\.is-dependabot == 'true'\s*\|\|\s*inputs\.all-ai-disabled != 'true'/u,
  );
  assert.match(
    String(standardsStep.with?.["stage-review"] ?? ""),
    /inputs\.all-ai-disabled != 'true'/u,
  );
  const targetDirs = String(standardsStep.with?.["target-dirs"] ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  assert.deepEqual(targetDirs, [
    `\${{ runner.temp }}/pr-context`,
    `\${{ runner.temp }}/pr-partitions`,
  ]);
  assert.notEqual(standardsStep["continue-on-error"], true);

  const uploadContextIdx = steps.findIndex(
    (step) => step.name === "Upload PR context artifact",
  );
  const uploadPartitionsIdx = steps.findIndex(
    (step) => step.name === "Upload unified PR partition artifact",
  );
  assert.ok(
    uploadContextIdx > standardsIdx,
    "collect must precede pr-context upload",
  );
  assert.ok(
    uploadPartitionsIdx > standardsIdx,
    "collect must precede pr-partitions upload",
  );

  const dependabotStageStep = steps.find(
    (step) => step.name === "Stage Dependabot payload",
  );
  assert.ok(dependabotStageStep?.env, "missing Stage Dependabot payload env");
  assert.equal(
    dependabotStageStep.env.STANDARDS_OPT_IN,
    `\${{ steps.standards.outputs.opted-in }}`,
  );
  assert.equal(
    dependabotStageStep.env.STANDARDS_DIR,
    `\${{ steps.standards.outputs.path }}`,
  );

  assert.match(
    String(workflow.jobs["review-code"]?.with?.["options-json"] ?? ""),
    /"block-outside-reads":true/u,
  );
  assert.match(
    String(workflow.jobs["review-security"]?.with?.["options-json"] ?? ""),
    /"block-outside-reads":true/u,
  );

  assert.ok(
    Object.keys(action.inputs ?? {}).length <= 7,
    "collect-review-standards must stay within maxActionInputs (7)",
  );
  const actionSteps = action.runs.steps;
  const ensureNodeIdx = actionSteps.findIndex(
    (step) => step.name === "Ensure Node is available",
  );
  const optInIdx = actionSteps.findIndex((step) => step.id === "opt-in");
  const downloadStep = actionSteps.find(
    (step) => step.uses === "$/.github/actions/download-standards",
  );
  assert.ok(ensureNodeIdx >= 0 && ensureNodeIdx < optInIdx);
  assert.ok(
    downloadStep,
    "collect-review-standards must invoke download-standards",
  );
  assert.notEqual(downloadStep["continue-on-error"], true);
  assert.match(
    String(downloadStep.if ?? ""),
    /steps\.opt-in\.outputs\.opted-in == 'true'/u,
  );
});

test("review prompts reference org-review.md within manifest caps and exclude spec-verify", () => {
  const codePrompt = fs.readFileSync(
    path.join(REVIEW_PROMPTS_DIR, "code-review.md"),
    "utf8",
  );
  const codeManifest = JSON.parse(
    fs.readFileSync(
      path.join(REVIEW_PROMPTS_DIR, "code-review.manifest.json"),
      "utf8",
    ),
  );
  const securityPrompt = fs.readFileSync(
    path.join(REVIEW_PROMPTS_DIR, "security-review.md"),
    "utf8",
  );
  const securityManifest = JSON.parse(
    fs.readFileSync(
      path.join(REVIEW_PROMPTS_DIR, "security-review.manifest.json"),
      "utf8",
    ),
  );
  const specPrompt = fs.readFileSync(
    path.join(REVIEW_PROMPTS_DIR, "spec-verify.md"),
    "utf8",
  );

  assert.equal(codeManifest.maxBytes, 2560);
  assert.ok(
    Buffer.byteLength(codePrompt, "utf8") <= codeManifest.maxBytes,
    "code-review.md must stay within code-review.manifest.json maxBytes",
  );
  assert.ok(
    codePrompt.includes(".automation-context/org-review.md"),
    "code-review.md must reference .automation-context/org-review.md",
  );
  assert.ok(
    codePrompt.includes(".automation-context/glossary.md"),
    "code-review.md must reference .automation-context/glossary.md",
  );
  assert.equal(
    codePrompt.includes("When `AGENTS.md`, `CLAUDE.md`, or a rules file"),
    false,
    "code-review.md must not retain duplicated Rule 7 ownership boilerplate",
  );

  assert.equal(securityManifest.maxBytes, 3072);
  assert.ok(
    Buffer.byteLength(securityPrompt, "utf8") <= securityManifest.maxBytes,
    "security-review.md must stay within security-review.manifest.json maxBytes",
  );
  assert.ok(
    securityPrompt.includes(".automation-context/org-review.md"),
    "security-review.md must reference .automation-context/org-review.md",
  );

  assert.equal(
    specPrompt.includes("org-review.md"),
    false,
    "spec-verify.md must not reference org-review.md",
  );
});

test("standards-opt-in evaluates org defaults, explicit opt-in/opt-out, external repos, and YAML edge cases", async () => {
  const { evaluateStandardsOptIn } = await loadModule(
    path.join(ACTIONS_DIR, "_shared", "standards-opt-in.mjs"),
  );

  const cases = [
    {
      label: "melodic-software/standards without standards_repository key",
      input: {
        repository: "melodic-software/standards",
        yamlText: "default_branch: main\n",
      },
      expected: { optedIn: true, reason: "org-default", configuredValue: "" },
    },
    {
      label: "melodic-software/automation-console without source-control.yaml",
      input: {
        repository: "melodic-software/automation-console",
        yamlText: null,
      },
      expected: { optedIn: true, reason: "org-default", configuredValue: "" },
    },
    {
      label: "melodic-software repo with explicit standards_repository",
      input: {
        repository: "melodic-software/ci-workflows",
        yamlText: "standards_repository: melodic-software/standards\n",
      },
      expected: {
        optedIn: true,
        reason: "explicit-opt-in",
        configuredValue: "melodic-software/standards",
      },
    },
    {
      label: "explicit opt-out with none",
      input: {
        repository: "melodic-software/ci-workflows",
        yamlText: "standards_repository: none\n",
      },
      expected: {
        optedIn: false,
        reason: "explicit-opt-out",
        configuredValue: "none",
      },
    },
    {
      label: "explicit opt-out with false (case-insensitive)",
      input: {
        repository: "melodic-software/ci-workflows",
        yamlText: "standards_repository: FALSE\n",
      },
      expected: {
        optedIn: false,
        reason: "explicit-opt-out",
        configuredValue: "FALSE",
      },
    },
    {
      label:
        "other standards repository opts out of melodic-software/standards",
      input: {
        repository: "melodic-software/ci-workflows",
        yamlText: "standards_repository: other-org/standards\n",
      },
      expected: {
        optedIn: false,
        reason: "other-repository",
        configuredValue: "other-org/standards",
      },
    },
    {
      label: "external repo without source-control.yaml defaults off",
      input: { repository: "external-org/demo", yamlText: null },
      expected: {
        optedIn: false,
        reason: "external-default",
        configuredValue: "",
      },
    },
    {
      label: "external repo with explicit melodic-software/standards opts in",
      input: {
        repository: "external-org/demo",
        yamlText: "standards_repository: melodic-software/standards\n",
      },
      expected: {
        optedIn: true,
        reason: "explicit-opt-in",
        configuredValue: "melodic-software/standards",
      },
    },
    {
      label: "double-quoted, inline-commented, CRLF YAML",
      input: {
        repository: "external-org/demo",
        yamlText:
          'default_branch: main\r\nstandards_repository: "melodic-software/standards" # canonical\r\n',
      },
      expected: {
        optedIn: true,
        reason: "explicit-opt-in",
        configuredValue: "melodic-software/standards",
      },
    },
    {
      label: "single-quoted opt-out with comment and CRLF",
      input: {
        repository: "melodic-software/demo",
        yamlText: "standards_repository: 'none' # opt out\r\n",
      },
      expected: {
        optedIn: false,
        reason: "explicit-opt-out",
        configuredValue: "none",
      },
    },
    {
      label: "UTF-8 BOM and CRLF explicit opt-in",
      input: {
        repository: "external-org/demo",
        yamlText: "\uFEFFstandards_repository: Melodic-Software/Standards\r\n",
      },
      expected: {
        optedIn: true,
        reason: "explicit-opt-in",
        configuredValue: "Melodic-Software/Standards",
      },
    },
    {
      label: "indented nested key ignored in favor of org default",
      input: {
        repository: "melodic-software/demo",
        yamlText: "nested:\n  standards_repository: none\n",
      },
      expected: { optedIn: true, reason: "org-default", configuredValue: "" },
    },
  ];

  for (const { label, input, expected } of cases) {
    assert.deepEqual(evaluateStandardsOptIn(input), expected, label);
  }
});

test("parseStandardsRepository matches download-standards/named.sh across YAML matrix", async () => {
  const { DEFAULT_STANDARDS_REPOSITORY, parseStandardsRepository } =
    await loadModule(path.join(ACTIONS_DIR, "_shared", "standards-opt-in.mjs"));

  const matrix = [
    ["plain match", "standards_repository: melodic-software/standards\n"],
    ["mixed case match", "standards_repository: Melodic-Software/Standards\n"],
    [
      "double quoted with inline comment",
      'standards_repository: "melodic-software/standards" # pinned\n',
    ],
    [
      "single quoted with trailing spaces",
      "standards_repository: 'melodic-software/standards'   \n",
    ],
    [
      "CRLF with quotes and comment",
      'default_branch: main\r\nstandards_repository: "melodic-software/standards" # comment\r\n',
    ],
    ["explicit none", "standards_repository: none\n"],
    ["explicit false", "standards_repository: false\n"],
    ["other repository", "standards_repository: acme/standards\n"],
    ["missing key", "default_branch: main\n"],
    [
      "indented key ignored",
      "nested:\n  standards_repository: melodic-software/standards\n",
    ],
    ["empty value with comment", "standards_repository:   # unset\n"],
    [
      "first matching line wins",
      "standards_repository: melodic-software/standards\nstandards_repository: none\n",
    ],
  ];

  for (const [label, yaml] of matrix) {
    const jsParsed = parseStandardsRepository(yaml);
    const shRun = spawnSync("bash", [NAMED_SH], {
      input: yaml,
      encoding: "utf8",
    });
    const shValue = shRun.stdout.replace(/\r?\n$/u, "");
    assert.equal(jsParsed.value, shValue, `${label}: parsed value mismatch`);
    const expectedMatch =
      jsParsed.value.toLowerCase() ===
      DEFAULT_STANDARDS_REPOSITORY.toLowerCase();
    assert.equal(
      shRun.status === 0,
      expectedMatch,
      `${label}: exit code parity mismatch (status=${shRun.status})`,
    );
  }
});

test("composeReviewCriteria covers org, extended, replace, dedup, whitespace-only, repo-only, and none", async () => {
  const { composeReviewCriteria, DEFAULT_APPEND_SEPARATOR } = await loadModule(
    path.join(ACTIONS_DIR, "collect-review-standards", "compose.mjs"),
  );

  const org = "# Org Review\n- Check contracts.\n";
  const repo = "# Repo Review\n- Check local invariants.\n";

  assert.deepEqual(
    composeReviewCriteria({ orgText: org, repoText: null }),
    { content: org, mode: "org" },
    "org only",
  );

  assert.deepEqual(
    composeReviewCriteria({ orgText: org, repoText: repo }),
    {
      content: `${org.trimEnd()}\n${DEFAULT_APPEND_SEPARATOR}${repo}`,
      mode: "extended",
    },
    "extended org + repo",
  );

  assert.deepEqual(
    composeReviewCriteria({
      orgText: org,
      repoText:
        "\uFEFF<!-- review-base: replace -->\r\n# Custom\r\n- Only repo.\r\n",
    }),
    {
      content: "<!-- review-base: replace -->\n# Custom\n- Only repo.\n",
      mode: "replace",
    },
    "replace with UTF-8 BOM and CRLF",
  );

  assert.deepEqual(
    composeReviewCriteria({ orgText: org, repoText: repo, isSelfRepo: true }),
    { content: org, mode: "org" },
    "self-repo dedup",
  );

  assert.deepEqual(
    composeReviewCriteria({
      orgText: org,
      repoText: `\uFEFF${org.replace(/\n/gu, "\r\n")}\r\n`,
    }),
    { content: org, mode: "org" },
    "identical-file dedup across BOM/CRLF/trailing newline",
  );

  assert.deepEqual(
    composeReviewCriteria({ orgText: org, repoText: "   \r\n\t \n" }),
    { content: org, mode: "org" },
    "whitespace-only repo REVIEW.md treated as absent",
  );

  assert.deepEqual(
    composeReviewCriteria({ orgText: null, repoText: repo }),
    { content: repo, mode: "repo-only" },
    "repo-only when opted out",
  );

  assert.deepEqual(
    composeReviewCriteria({ orgText: "  \n", repoText: "\t\r\n" }),
    { content: "", mode: "none" },
    "none when both empty",
  );
});

test("collect.mjs rejects symlinked files, symlinked parent directories, traversal, absolute paths, and null bytes", async () => {
  const { readConfinedRegularFile, runOptIn } = await loadModule(COLLECT_CLI);

  const root = makeTemporaryDirectory("collect-confined-root-");
  const outside = makeTemporaryDirectory("collect-confined-outside-");
  writeFile(path.join(outside, "secret.md"), "# Secret\n");
  writeFile(
    path.join(outside, "conventions", "source-control.yaml"),
    "standards_repository: none\n",
  );
  writeFile(
    path.join(outside, "source-control.yaml"),
    "standards_repository: none\n",
  );

  fs.symlinkSync(path.join(outside, "secret.md"), path.join(root, "REVIEW.md"));
  assert.throws(
    () =>
      readConfinedRegularFile({
        rootDir: root,
        relativePath: "REVIEW.md",
      }),
    /symlink/u,
  );

  fs.symlinkSync(outside, path.join(root, "docs"));
  assert.throws(
    () =>
      readConfinedRegularFile({
        rootDir: root,
        relativePath: "docs/conventions/source-control.yaml",
      }),
    /symlink/u,
  );
  assert.throws(
    () =>
      runOptIn({
        cwd: root,
        env: { REPOSITORY: "melodic-software/demo" },
      }),
    /symlink/u,
  );

  fs.mkdirSync(path.join(root, "nested-docs"), { recursive: true });
  fs.symlinkSync(
    path.join(outside, "conventions"),
    path.join(root, "nested-docs", "conventions"),
  );
  assert.throws(
    () =>
      readConfinedRegularFile({
        rootDir: root,
        relativePath: "nested-docs/conventions/source-control.yaml",
      }),
    /symlink/u,
  );

  for (const badPath of [
    "../secret.md",
    "docs/../secret.md",
    ["..", "..", "secret.md"].join("/"),
  ]) {
    assert.throws(
      () => readConfinedRegularFile({ rootDir: root, relativePath: badPath }),
      /parent traversal/u,
      badPath,
    );
  }

  for (const absPath of ["/etc/passwd", "\\etc\\passwd", "C:\\secret.md"]) {
    assert.throws(
      () => readConfinedRegularFile({ rootDir: root, relativePath: absPath }),
      /absolute path/u,
      absPath,
    );
  }

  for (const nullPath of [
    "REVIEW.md\0.txt",
    "docs/conventions/source-control.yaml\0",
  ]) {
    assert.throws(
      () => readConfinedRegularFile({ rootDir: root, relativePath: nullPath }),
      /null byte/u,
      nullPath,
    );
  }
});

test("collect.mjs fails closed on missing/empty standards REVIEW.md and zero existing target directories", async () => {
  const { runStage, stageTrustedFiles } = await loadModule(COLLECT_CLI);

  const workspace = makeTemporaryDirectory("collect-fail-closed-ws-");
  const standardsDir = makeTemporaryDirectory("collect-fail-closed-std-");
  const targetDir = makeTemporaryDirectory("collect-fail-closed-target-");

  assert.throws(
    () =>
      runStage({
        cwd: workspace,
        env: {
          OPTED_IN: "true",
          STANDARDS_DIR: standardsDir,
          REPOSITORY: "melodic-software/demo",
          TARGET_DIRS: targetDir,
        },
      }),
    /not found/u,
    "missing standards REVIEW.md must fail closed",
  );

  writeFile(path.join(standardsDir, "REVIEW.md"), "   \r\n\t \n");
  assert.throws(
    () =>
      runStage({
        cwd: workspace,
        env: {
          OPTED_IN: "true",
          STANDARDS_DIR: standardsDir,
          REPOSITORY: "melodic-software/demo",
          TARGET_DIRS: targetDir,
        },
      }),
    /empty/u,
    "whitespace-only standards REVIEW.md must fail closed",
  );

  writeFile(path.join(standardsDir, "REVIEW.md"), "# Org Review\n- Rule 1.\n");
  const missingTarget = path.join(workspace, "does-not-exist");
  assert.throws(
    () =>
      stageTrustedFiles({
        entries: [{ filename: "org-review.md", content: "# Org\n" }],
        targetDirs: [missingTarget],
      }),
    /No existing target directories/u,
  );
  assert.throws(
    () =>
      runStage({
        cwd: workspace,
        env: {
          OPTED_IN: "true",
          STANDARDS_DIR: standardsDir,
          REPOSITORY: "melodic-software/demo",
          TARGET_DIRS: `${missingTarget}\n${path.join(workspace, "also-missing")}`,
        },
      }),
    /No existing target directories/u,
  );
});

function runGlossaryStage({
  repositoryFiles = {},
  standardsFiles = {},
  env = {},
}) {
  const root = makeTemporaryDirectory("collect-glossary-");
  const directories = {};
  for (const name of ["workspace", "standards", "context", "partitions"]) {
    directories[name] = path.join(root, name);
    fs.mkdirSync(directories[name]);
  }
  for (const [directory, files] of [
    [directories.workspace, repositoryFiles],
    [
      directories.standards,
      { "REVIEW.md": "# Org Criteria\n", ...standardsFiles },
    ],
  ]) {
    for (const [name, content] of Object.entries(files)) {
      writeFile(path.join(directory, name), content);
    }
  }
  const outputFile = path.join(root, "github-output.txt");
  const result = runCollectCli("stage", {
    cwd: directories.workspace,
    env: {
      OPTED_IN: "true",
      STANDARDS_DIR: directories.standards,
      REPOSITORY: "melodic-software/demo",
      TARGET_DIRS: `${directories.context}\n${directories.partitions}`,
      GITHUB_OUTPUT: outputFile,
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const [context, partitions] = [
    directories.context,
    directories.partitions,
  ].map((directory) => {
    const file = path.join(directory, "glossary.md");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  });
  assert.equal(partitions, context);
  return {
    glossary: context,
    outputs: fs.readFileSync(outputFile, "utf8"),
    stdout: result.stdout,
  };
}

const SHARED_GLOSSARY = "standards/process/automation-glossary.md";
const SHARED_SECTION = `<!-- melodic-software/standards: ${SHARED_GLOSSARY} -->\n\nShared words.\n`;
const CRITERIA_OUTPUTS = "criteria-staged=true\ncriteria-mode=org\n";

test("the review gets the shared glossary and the first glossary of the repository", () => {
  const standardsFiles = { [SHARED_GLOSSARY]: "Shared words.\n" };
  for (const [repositoryFiles, expected] of [
    [{}, SHARED_SECTION],
    [
      { "GLOSSARY.md": "Own words.\n", "docs/glossary.md": "Other words.\n" },
      `${SHARED_SECTION}\n<!-- this repository: GLOSSARY.md -->\n\nOwn words.\n`,
    ],
    [
      { "docs/glossary.md": "Own words.\n" },
      `${SHARED_SECTION}\n<!-- this repository: docs/glossary.md -->\n\nOwn words.\n`,
    ],
  ]) {
    const { glossary, outputs } = runGlossaryStage({
      repositoryFiles,
      standardsFiles,
    });
    assert.equal(glossary, expected);
    assert.equal(outputs, CRITERIA_OUTPUTS);
  }
});

test("a repository that does not use the standards gets only its own glossary", () => {
  const { glossary, outputs } = runGlossaryStage({
    repositoryFiles: { "GLOSSARY.md": "Own words.\n" },
    standardsFiles: { [SHARED_GLOSSARY]: "Shared words.\n" },
    env: { OPTED_IN: "false", STANDARDS_DIR: "" },
  });
  assert.equal(
    glossary,
    "<!-- this repository: GLOSSARY.md -->\n\nOwn words.\n",
  );
  assert.equal(outputs, "criteria-staged=false\ncriteria-mode=none\n");
});

test("a glossary that is missing, too long or unreadable leaves the rest of the review context as it is", () => {
  const standardsFiles = { [SHARED_GLOSSARY]: "Shared words.\n" };

  assert.equal(runGlossaryStage({}).glossary, null);
  assert.equal(runGlossaryStage({}).outputs, CRITERIA_OUTPUTS);

  const atLimit = runGlossaryStage({
    repositoryFiles: { "GLOSSARY.md": "a".repeat(8192) },
  });
  assert.ok(atLimit.glossary.endsWith(`${"a".repeat(8192)}\n`));

  const tooLong = runGlossaryStage({
    repositoryFiles: { "GLOSSARY.md": "a".repeat(8193) },
    standardsFiles,
  });
  assert.equal(tooLong.glossary, SHARED_SECTION);
  assert.equal(tooLong.outputs, CRITERIA_OUTPUTS);
  assert.match(tooLong.stdout, /::notice::.*GLOSSARY\.md has 8193 bytes/u);

  const directory = runGlossaryStage({
    repositoryFiles: { "GLOSSARY.md/page.md": "Own words.\n" },
    standardsFiles,
  });
  assert.equal(directory.glossary, SHARED_SECTION);
  assert.equal(directory.outputs, CRITERIA_OUTPUTS);
  assert.match(directory.stdout, /::notice::/u);
});

test("a glossary symlink is refused and does not stop the review", async () => {
  const { runStage } = await loadModule(COLLECT_CLI);
  const workspace = makeTemporaryDirectory("collect-glossary-link-");
  const target = makeTemporaryDirectory("collect-glossary-link-target-");
  const outside = makeTemporaryDirectory("collect-glossary-link-outside-");
  writeFile(path.join(outside, "secret.md"), "Secret.\n");
  writeFile(path.join(workspace, "REVIEW.md"), "# Repo Criteria\n");
  fs.symlinkSync(
    path.join(outside, "secret.md"),
    path.join(workspace, "GLOSSARY.md"),
  );
  const result = runStage({
    cwd: workspace,
    env: { REPOSITORY: "another-owner/demo", TARGET_DIRS: target },
  });
  assert.equal(result.mode, "repo-only");
  assert.deepEqual(fs.readdirSync(target), ["org-review.md"]);
});

test("a glossary alone does not fail a run without target directories", async () => {
  const { runStage } = await loadModule(COLLECT_CLI);
  const workspace = makeTemporaryDirectory("collect-glossary-no-target-");
  writeFile(path.join(workspace, "GLOSSARY.md"), "Own words.\n");
  const result = runStage({
    cwd: workspace,
    env: {
      REPOSITORY: "another-owner/demo",
      TARGET_DIRS: path.join(workspace, "missing"),
    },
  });
  assert.equal(result.mode, "none");
});

test("E2E: collect.mjs CLI and _execute-agent.yml flattening deliver org-review.md for Tier 1 and Tier 2", async () => {
  const { DEFAULT_APPEND_SEPARATOR } = await loadModule(
    path.join(ACTIONS_DIR, "collect-review-standards", "compose.mjs"),
  );
  const executeAgent = readYaml(path.join(WORKFLOWS_DIR, "_execute-agent.yml"));
  const flattenStep = executeAgent.jobs["run-agent"].steps.find(
    (step) => step.name === "Flatten partition context directory",
  );
  assert.ok(
    flattenStep?.run,
    "missing Flatten partition context directory step",
  );

  const orgCriteria = "# Org Criteria\n- Verify trust boundaries.\n";
  const repoCriteria = "# Repo Criteria\n- Verify partition layout.\n";
  const expectedComposed = `${orgCriteria.trimEnd()}\n${DEFAULT_APPEND_SEPARATOR}${repoCriteria}`;

  const workspace = makeTemporaryDirectory("collect-e2e-ws-");
  const standardsDir = makeTemporaryDirectory("collect-e2e-std-");
  writeFile(
    path.join(workspace, "docs", "conventions", "source-control.yaml"),
    "standards_repository: melodic-software/standards\n",
  );
  writeFile(path.join(workspace, "REVIEW.md"), repoCriteria);
  writeFile(path.join(standardsDir, "REVIEW.md"), orgCriteria);

  const sha = "b".repeat(40);

  const tier1Root = makeTemporaryDirectory("collect-e2e-tier1-");
  const tier1Context = path.join(tier1Root, "pr-context");
  const tier1Partitions = path.join(tier1Root, "pr-partitions");
  writeFile(
    path.join(tier1Context, "manifest.json"),
    '{"partition_id":"full"}\n',
  );
  writeFile(path.join(tier1Context, "pr.diff"), "diff --git a/a b/a\n");
  writeFile(path.join(tier1Context, "pr-context.json"), '{"number":1}\n');

  const tier1OutputsFile = path.join(tier1Root, "github-output.txt");
  writeFile(tier1OutputsFile, "");

  const tier1OptIn = runCollectCli("opt-in", {
    cwd: workspace,
    env: {
      REPOSITORY: "melodic-software/demo",
      GITHUB_OUTPUT: tier1OutputsFile,
    },
  });
  assert.equal(tier1OptIn.status, 0, tier1OptIn.stderr);

  const tier1Stage = runCollectCli("stage", {
    cwd: workspace,
    env: {
      OPTED_IN: parseGithubOutputs(tier1OutputsFile)["opted-in"],
      STANDARDS_DIR: standardsDir,
      STANDARDS_SHA: sha,
      REPOSITORY: "melodic-software/demo",
      TARGET_DIRS: `${tier1Context}\n${tier1Partitions}`,
      GITHUB_OUTPUT: tier1OutputsFile,
    },
  });
  assert.equal(tier1Stage.status, 0, tier1Stage.stderr);
  assert.equal(fs.existsSync(tier1Partitions), false);

  const tier1Outputs = parseGithubOutputs(tier1OutputsFile);
  assert.equal(tier1Outputs["opted-in"], "true");
  assert.equal(tier1Outputs["criteria-staged"], "true");
  assert.equal(tier1Outputs["criteria-mode"], "extended");
  assert.match(tier1Stage.stdout, /staged org-review\.md \(mode=extended,/u);

  const tier1AgentWork = makeTemporaryDirectory("collect-e2e-agent-t1-");
  fs.cpSync(tier1Context, path.join(tier1AgentWork, ".automation-context"), {
    recursive: true,
  });
  const tier1Flatten = spawnSync("bash", ["-c", flattenStep.run], {
    cwd: tier1AgentWork,
    encoding: "utf8",
    env: { ...process.env, SUBDIR: "nonexistent" },
  });
  assert.equal(tier1Flatten.status, 0, tier1Flatten.stderr);
  assert.equal(
    fs.readFileSync(
      path.join(tier1AgentWork, ".automation-context", "org-review.md"),
      "utf8",
    ),
    expectedComposed,
  );
  assert.equal(
    fs.readFileSync(
      path.join(tier1AgentWork, ".automation-context", "pr.diff"),
      "utf8",
    ),
    "diff --git a/a b/a\n",
  );

  const tier2Root = makeTemporaryDirectory("collect-e2e-tier2-");
  const tier2Context = path.join(tier2Root, "pr-context");
  const tier2Partitions = path.join(tier2Root, "pr-partitions");
  writeFile(
    path.join(tier2Context, "partition-summary.json"),
    '{"partitions":[]}\n',
  );
  for (const id of ["01", "02"]) {
    writeFile(
      path.join(tier2Partitions, id, "manifest.json"),
      JSON.stringify({
        partition_id: `p${id}`,
        diff_file: `partition-${id}.diff`,
      }),
    );
    writeFile(
      path.join(tier2Partitions, id, `partition-${id}.diff`),
      `diff --git a/file-${id}.js b/file-${id}.js\n`,
    );
    writeFile(
      path.join(tier2Partitions, id, "pr-context.json"),
      JSON.stringify({ number: 2, partition: id }),
    );
  }

  const tier2OutputsFile = path.join(tier2Root, "github-output.txt");
  writeFile(tier2OutputsFile, "");

  const tier2OptIn = runCollectCli("opt-in", {
    cwd: workspace,
    env: {
      REPOSITORY: "melodic-software/demo",
      GITHUB_OUTPUT: tier2OutputsFile,
    },
  });
  assert.equal(tier2OptIn.status, 0, tier2OptIn.stderr);

  const tier2Stage = runCollectCli("stage", {
    cwd: workspace,
    env: {
      OPTED_IN: parseGithubOutputs(tier2OutputsFile)["opted-in"],
      STANDARDS_DIR: standardsDir,
      STANDARDS_SHA: sha,
      REPOSITORY: "melodic-software/demo",
      TARGET_DIRS: `${tier2Context}\n${tier2Partitions}`,
      GITHUB_OUTPUT: tier2OutputsFile,
    },
  });
  assert.equal(tier2Stage.status, 0, tier2Stage.stderr);

  const tier2Outputs = parseGithubOutputs(tier2OutputsFile);
  assert.equal(tier2Outputs["opted-in"], "true");
  assert.equal(tier2Outputs["criteria-staged"], "true");
  assert.equal(tier2Outputs["criteria-mode"], "extended");
  assert.equal(
    fs.readFileSync(path.join(tier2Context, "org-review.md"), "utf8"),
    expectedComposed,
  );
  assert.equal(
    fs.existsSync(path.join(tier2Partitions, "01", "org-review.md")),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(tier2Partitions, "02", "org-review.md")),
    false,
  );

  for (const id of ["01", "02"]) {
    const agentWork = makeTemporaryDirectory(`collect-e2e-agent-t2-${id}-`);
    fs.cpSync(tier2Partitions, path.join(agentWork, ".automation-context"), {
      recursive: true,
    });
    const flatten = spawnSync("bash", ["-c", flattenStep.run], {
      cwd: agentWork,
      encoding: "utf8",
      env: { ...process.env, SUBDIR: id },
    });
    assert.equal(flatten.status, 0, `flatten ${id} failed: ${flatten.stderr}`);
    assert.equal(
      fs.readFileSync(
        path.join(agentWork, ".automation-context", "org-review.md"),
        "utf8",
      ),
      expectedComposed,
      `partition ${id} org-review.md mismatch`,
    );
    assert.equal(
      fs.readFileSync(
        path.join(agentWork, ".automation-context", `partition-${id}.diff`),
        "utf8",
      ),
      `diff --git a/file-${id}.js b/file-${id}.js\n`,
      `partition ${id} diff missing after flatten`,
    );
    assert.equal(
      JSON.parse(
        fs.readFileSync(
          path.join(agentWork, ".automation-context", "manifest.json"),
          "utf8",
        ),
      ).partition_id,
      `p${id}`,
    );
  }
});

test("E2E: publish-pipeline-verdict pr-reduce-payload succeeds with org-review.md beside partition-summary.json", async () => {
  const { stageWorkflowPayload } = await loadModule(
    path.join(__dirname, "stage-workflow-payload.mjs"),
  );
  const { stageTrustedFiles } = await loadModule(COLLECT_CLI);

  const root = makeTemporaryDirectory("collect-e2e-reduce-");
  const prContext = path.join(root, "pr-context");
  const outputsDir = path.join(root, "structured-outputs");
  const otelDir = path.join(root, "otel-outputs");
  const commentsFile = path.join(root, "pr-issue-comments.json");
  const summaryFile = path.join(prContext, "partition-summary.json");
  const reducePayloadFile = path.join(root, "reduce-verdicts-payload.json");

  fs.mkdirSync(prContext, { recursive: true });
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.mkdirSync(otelDir, { recursive: true });
  writeFile(commentsFile, "[]\n");
  writeFile(
    summaryFile,
    JSON.stringify({
      coverage_mode: "partitioned",
      partitions: [
        { id: "01", partitionId: "p01", requiredFilesReviewed: ["src/a.ts"] },
        { id: "02", partitionId: "p02", requiredFilesReviewed: ["src/b.ts"] },
      ],
    }),
  );

  stageTrustedFiles({
    entries: [{ filename: "org-review.md", content: "# Org Criteria\n" }],
    targetDirs: [prContext],
  });

  stageWorkflowPayload("pr-reduce-payload", {
    REPOSITORY: "melodic-software/demo",
    PR_NUMBER: "42",
    HEAD_SHA: "c".repeat(40),
    CTX_RESULT: "success",
    STAGE: "all",
    RUN_CODE: "true",
    RUN_SEC: "true",
    RUN_SPEC: "false",
    SPEC_ENABLED: "false",
    SPEC_SKIP: "true",
    SPEC_MODE: "",
    SPEC_RESULTS: "skipped",
    SEC_SKIP_REASON: "",
    DEPENDABOT_TIER: "not-dependabot",
    RUN_ATTEMPT: "1",
    SUMMARY_FILE: summaryFile,
    PARTITION_SUMMARY_JSON: "",
    OUTPUTS_DIR: outputsDir,
    OTEL_DIR: otelDir,
    COMMENTS_FILE: commentsFile,
    CODE_DISABLED: "false",
    SEC_DISABLED: "false",
    CODE_LEGS: "",
    SEC_LEGS: "",
    SPEC_LEGS: "",
    SWITCH_FLAGS: "{}",
    IS_SAME_REPO: "true",
    REDUCE_PAYLOAD: reducePayloadFile,
  });

  const payload = JSON.parse(fs.readFileSync(reducePayloadFile, "utf8"));
  assert.equal(payload.repository, "melodic-software/demo");
  assert.equal(payload.prNumber, 42);
  assert.equal(payload.headSha, "c".repeat(40));
  assert.equal(payload.ctxResult, "success");
  assert.equal(payload.partitionSummaryFile, summaryFile);
  assert.equal(payload.runCodeReview, true);
  assert.equal(payload.runSecurityReview, true);
  assert.equal(payload.needCodeReview, false);
  assert.equal(payload.needSecurityReview, false);
  assert.equal(
    fs.readFileSync(path.join(prContext, "org-review.md"), "utf8"),
    "# Org Criteria\n",
  );
});
