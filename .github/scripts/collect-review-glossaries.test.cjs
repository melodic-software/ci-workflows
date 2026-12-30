"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const COLLECT_CLI = path.join(
  __dirname,
  "..",
  "actions",
  "collect-review-standards",
  "collect.mjs",
);

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function runGlossaryStage({ repositoryFiles = {}, standardsFiles = {}, env = {} }) {
  const root = makeTemporaryDirectory("collect-glossary-");
  const directories = {};
  for (const name of ["workspace", "standards", "context", "partitions"]) {
    directories[name] = path.join(root, name);
    fs.mkdirSync(directories[name]);
  }
  for (const [directory, files] of [
    [directories.workspace, repositoryFiles],
    [directories.standards, { "REVIEW.md": "# Org Criteria\n", ...standardsFiles }],
  ]) {
    for (const [name, content] of Object.entries(files)) {
      writeFile(path.join(directory, name), content);
    }
  }
  const outputFile = path.join(root, "github-output.txt");
  const result = spawnSync(process.execPath, [COLLECT_CLI, "stage"], {
    cwd: directories.workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      OPTED_IN: "true",
      STANDARDS_DIR: directories.standards,
      REPOSITORY: "melodic-software/demo",
      TARGET_DIRS: `${directories.context}\n${directories.partitions}`,
      GITHUB_OUTPUT: outputFile,
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const [context, partitions] = [directories.context, directories.partitions].map((directory) => {
    const file = path.join(directory, "glossary.md");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  });
  assert.equal(partitions, context);
  return { glossary: context, outputs: fs.readFileSync(outputFile, "utf8"), stdout: result.stdout };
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
      {
        "GLOSSARY.md": "Own words.\n",
        "GLOSSARY-MAP.md": "Map links.\n",
        "docs/glossary.md": "Other words.\n",
      },
      `${SHARED_SECTION}\n<!-- this repository: GLOSSARY.md -->\n\nOwn words.\n\n<!-- this repository: GLOSSARY-MAP.md -->\n\nMap links.\n`,
    ],
    [
      { "GLOSSARY-MAP.md": "Map links.\n", "docs/glossary.md": "Other words.\n" },
      `${SHARED_SECTION}\n<!-- this repository: GLOSSARY-MAP.md -->\n\nMap links.\n`,
    ],
    [
      { "docs/glossary.md": "Own words.\n" },
      `${SHARED_SECTION}\n<!-- this repository: docs/glossary.md -->\n\nOwn words.\n`,
    ],
  ]) {
    const { glossary, outputs } = runGlossaryStage({ repositoryFiles, standardsFiles });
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
  assert.equal(glossary, "<!-- this repository: GLOSSARY.md -->\n\nOwn words.\n");
  assert.equal(outputs, "criteria-staged=false\ncriteria-mode=none\n");
});

test("a glossary that is missing or unreadable leaves the rest of the review context as it is", () => {
  const standardsFiles = { [SHARED_GLOSSARY]: "Shared words.\n" };

  const missing = runGlossaryStage({});
  assert.equal(missing.glossary, null);
  assert.equal(missing.outputs, CRITERIA_OUTPUTS);

  const directory = runGlossaryStage({
    repositoryFiles: { "GLOSSARY.md/page.md": "Own words.\n" },
    standardsFiles,
  });
  assert.equal(directory.glossary, SHARED_SECTION);
  assert.equal(directory.outputs, CRITERIA_OUTPUTS);
  assert.match(directory.stdout, /::notice::/u);
});

test("a glossary symlink is refused and does not stop the review", async () => {
  const { runStage } = await import(pathToFileURL(COLLECT_CLI).href);
  const workspace = makeTemporaryDirectory("collect-glossary-link-");
  const target = makeTemporaryDirectory("collect-glossary-link-target-");
  const outside = makeTemporaryDirectory("collect-glossary-link-outside-");
  writeFile(path.join(outside, "secret.md"), "Secret.\n");
  writeFile(path.join(workspace, "REVIEW.md"), "# Repo Criteria\n");
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(workspace, "GLOSSARY.md"));
  const result = await runStage({
    cwd: workspace,
    env: { REPOSITORY: "another-owner/demo", TARGET_DIRS: target },
  });
  assert.equal(result.mode, "repo-only");
  assert.deepEqual(fs.readdirSync(target), ["org-review.md"]);

  const mapWorkspace = makeTemporaryDirectory("collect-glossary-map-link-");
  const mapTarget = makeTemporaryDirectory("collect-glossary-map-link-target-");
  writeFile(path.join(mapWorkspace, "REVIEW.md"), "# Repo Criteria\n");
  writeFile(path.join(mapWorkspace, "GLOSSARY.md"), "Own words.\n");
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(mapWorkspace, "GLOSSARY-MAP.md"));
  const mapResult = spawnSync(process.execPath, [COLLECT_CLI, "stage"], {
    cwd: mapWorkspace,
    encoding: "utf8",
    env: { ...process.env, REPOSITORY: "another-owner/demo", TARGET_DIRS: mapTarget },
  });
  assert.equal(mapResult.status, 0, mapResult.stderr);
  assert.deepEqual(fs.readdirSync(mapTarget).sort(), ["glossary.md", "org-review.md"]);
  assert.equal(
    fs.readFileSync(path.join(mapTarget, "glossary.md"), "utf8"),
    "<!-- this repository: GLOSSARY.md -->\n\nOwn words.\n",
  );
  assert.match(
    mapResult.stdout,
    /::notice::.*Refusing symlink in confined path: GLOSSARY-MAP\.md/u,
  );
});

test("a glossary alone does not fail a run without target directories", async () => {
  const { runStage } = await import(pathToFileURL(COLLECT_CLI).href);
  const workspace = makeTemporaryDirectory("collect-glossary-no-target-");
  writeFile(path.join(workspace, "GLOSSARY.md"), "Own words.\n");
  const result = await runStage({
    cwd: workspace,
    env: { REPOSITORY: "another-owner/demo", TARGET_DIRS: path.join(workspace, "missing") },
  });
  assert.equal(result.mode, "none");
});

test("stages additionalGlossaryPaths after the fallback glossary and skips unsafe entries", () => {
  const { glossary, stdout } = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        additionalGlossaryPaths: [
          "../escape.md",
          "contexts/a/GLOSSARY.md",
          "bad\n::error::spoofed",
        ],
      }),
      "docs/glossary.md": "Short.\n",
      "contexts/a/GLOSSARY.md": "Tiny.\n",
    },
    standardsFiles: { [SHARED_GLOSSARY]: "Shared words.\n" },
  });
  assert.equal(
    glossary,
    `${SHARED_SECTION}\n<!-- this repository: docs/glossary.md -->\n\nShort.\n\n<!-- this repository: contexts/a/GLOSSARY.md -->\n\nTiny.\n`,
  );
  assert.match(stdout, /::notice::.*Refusing parent traversal path/u);
  assert.match(
    stdout,
    /::notice::.*ignoring additionalGlossaryPaths entry with control characters/u,
  );
  assert.ok(
    !stdout.includes("\n::error::spoofed"),
    "workflow command injection via control characters must be blocked/escaped",
  );
});

test("takes file names from the standards policy and escapes a policy that does not parse", () => {
  const standardsFiles = {
    "components/glossary-policy/policy.json": JSON.stringify({ glossaryFileName: "WORDS.md" }),
  };
  const named = runGlossaryStage({ repositoryFiles: { "WORDS.md": "Own.\n" }, standardsFiles });
  assert.equal(named.glossary, "<!-- this repository: WORDS.md -->\n\nOwn.\n");

  const invalidJsonWithNewline = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": "{bad\n::error::injected",
      "WORDS.md": "Own.\n",
    },
    standardsFiles,
  });
  assert.ok(invalidJsonWithNewline.glossary.includes("Own."));
  assert.ok(
    !invalidJsonWithNewline.stdout.includes("\n::error::injected"),
    "JSON parse error messages must be workflow-command escaped",
  );
});

const MOCK_STANDARDS_CONFIG_MJS = `
import path from "node:path";

export const DEFAULT_POLICY_PATH = "components/glossary-policy/policy.json";

export async function loadDefaultPolicy({ defaultPolicyPath, readFile }) {
  const raw = await readFile(defaultPolicyPath);
  return JSON.parse(raw);
}

export async function loadConfig({ repoRoot, defaultPolicyPath, readFile }) {
  const base = await loadDefaultPolicy({ defaultPolicyPath, readFile });
  const dddRaw = await readFile(path.join(repoRoot, "docs/conventions/domain-driven-design.yaml"));
  const ddd = {};
  if (dddRaw) {
    for (const line of dddRaw.split(/\\r?\\n/u)) {
      const m = /^([a-z_]+)\\s*:\\s*(.+)$/u.exec(line.trim());
      if (m && m[1] === "glossary_file") ddd.additionalGlossaryPaths = [m[2].trim()];
      if (m && m[1] === "glossary_map_file") ddd.glossaryMapPath = m[2].trim();
    }
  }
  const repoRaw = await readFile(path.join(repoRoot, ".github/glossary-policy.json"));
  const repo = repoRaw ? JSON.parse(repoRaw) : {};
  return {
    ...base,
    ...ddd,
    ...repo,
    additionalGlossaryPaths: [
      ...new Set([
        ...(base.additionalGlossaryPaths || []),
        ...(ddd.additionalGlossaryPaths || []),
        ...(repo.additionalGlossaryPaths || []),
      ]),
    ],
  };
}
`;

const MOCK_STANDARDS_STAGE_MJS = `
import path from "node:path";

export async function stageGlossaries({ trackedPaths, changedFiles = [], config, readFilePort }) {
  const tracked = new Set(trackedPaths);
  const rootPath = config.glossaryFileName;
  const mapPath = config.glossaryMapPath || config.glossaryMapFileName;
  const staged = [];

  async function addFile(filePath) {
    if (tracked.has(filePath)) {
      staged.push({ path: filePath, content: await readFilePort(filePath) });
    }
  }

  await addFile(rootPath);
  await addFile(mapPath);
  const others = [...tracked]
    .filter((p) => p !== rootPath && p !== mapPath)
    .sort((a, b) => a.localeCompare(b));
  const extraSet = new Set(config.additionalGlossaryPaths || []);
  for (const p of others) {
    const dir = path.posix.dirname(p);
    const isCanonical = path.posix.basename(p) === config.glossaryFileName && !extraSet.has(p);
    const inScope =
      changedFiles.includes(p) ||
      (isCanonical && changedFiles.some((f) => dir === "." || f.startsWith(dir + "/")));
    if (inScope) {
      await addFile(p);
    }
  }
  return { staged };
}
`;

test("glossaries of any size reach the review, with and without the standards modules", () => {
  const [root, map, shared, context] = ["r", "m", "s", "c"].map((letter) => letter.repeat(200_000));
  const standardsModules = {
    "components/glossary-policy/policy.json": JSON.stringify({
      glossaryFileName: "GLOSSARY.md",
      glossaryMapFileName: "GLOSSARY-MAP.md",
    }),
    "components/glossary-policy/lib/config.mjs": MOCK_STANDARDS_CONFIG_MJS,
    "components/glossary-policy/lib/stage-budget.mjs": MOCK_STANDARDS_STAGE_MJS,
  };
  for (const modules of [{}, standardsModules]) {
    const { glossary, stdout } = runGlossaryStage({
      repositoryFiles: {
        ".github/glossary-policy.json": JSON.stringify({
          additionalGlossaryPaths: ["contexts/a/GLOSSARY.md"],
        }),
        "GLOSSARY.md": root,
        "GLOSSARY-MAP.md": map,
        "contexts/a/GLOSSARY.md": context,
      },
      standardsFiles: { [SHARED_GLOSSARY]: shared, ...modules },
    });
    for (const text of [shared, root, map, context]) {
      assert.ok(glossary.includes(text));
    }
    assert.doesNotMatch(stdout, /::notice::/u);
  }
});

test("delegates to standards for CHANGED_FILES progressive disclosure and DDD YAML", () => {
  const standardsFiles = {
    [SHARED_GLOSSARY]: "Shared org terms.\n",
    "components/glossary-policy/policy.json": JSON.stringify({
      glossaryFileName: "GLOSSARY.md",
      glossaryMapFileName: "GLOSSARY-MAP.md",
      additionalGlossaryPaths: [],
    }),
    "components/glossary-policy/lib/config.mjs": MOCK_STANDARDS_CONFIG_MJS,
    "components/glossary-policy/lib/stage-budget.mjs": MOCK_STANDARDS_STAGE_MJS,
  };

  const progressive = runGlossaryStage({
    repositoryFiles: {
      "GLOSSARY.md": "Root terms.\n",
      "GLOSSARY-MAP.md": "- [Billing](packages/billing/GLOSSARY.md)\n",
      "packages/billing/GLOSSARY.md": "Billing terms.\n",
      "packages/shipping/GLOSSARY.md": "Shipping terms.\n",
      "docs/conventions/domain-driven-design.yaml": "glossary_file: docs/custom-glossary.md\n",
      "docs/custom-glossary.md": "DDD YAML glossary terms.\n",
    },
    standardsFiles,
    env: { CHANGED_FILES: "packages/billing/src/invoice.ts\ndocs/custom-glossary.md\n" },
  });

  assert.ok(progressive.glossary.includes("<!-- this repository: GLOSSARY.md -->"));
  assert.ok(progressive.glossary.includes("<!-- this repository: GLOSSARY-MAP.md -->"));
  assert.ok(
    progressive.glossary.includes("<!-- this repository: packages/billing/GLOSSARY.md -->"),
    "CHANGED_FILES must stage matching directory canonical glossary",
  );
  assert.ok(
    !progressive.glossary.includes("packages/shipping/GLOSSARY.md"),
    "unrelated context glossary must not be staged when outside CHANGED_FILES",
  );
  assert.ok(
    progressive.glossary.includes("<!-- this repository: docs/custom-glossary.md -->"),
    "DDD YAML glossary_file override must be honored when changed",
  );
});

test("refuses symlinked standards stage-budget module escaping STANDARDS_DIR and falls back cleanly", () => {
  const root = makeTemporaryDirectory("collect-glossary-symlink-lib-");
  const workspace = path.join(root, "workspace");
  const standards = path.join(root, "standards");
  const outside = path.join(root, "outside");
  const target = path.join(root, "target");
  for (const dir of [workspace, standards, outside, target]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  writeFile(path.join(workspace, "GLOSSARY.md"), "Own words.\n");
  writeFile(path.join(standards, "REVIEW.md"), "# Org Criteria\n");
  writeFile(path.join(standards, SHARED_GLOSSARY), "Shared words.\n");
  writeFile(path.join(outside, "evil.mjs"), "throw new Error('escaped');\n");
  fs.mkdirSync(path.join(standards, "components", "glossary-policy", "lib"), { recursive: true });
  fs.symlinkSync(
    path.join(outside, "evil.mjs"),
    path.join(standards, "components", "glossary-policy", "lib", "stage-budget.mjs"),
  );
  fs.symlinkSync(
    path.join(outside, "evil.mjs"),
    path.join(standards, "components", "glossary-policy", "lib", "config.mjs"),
  );

  const outputFile = path.join(root, "github-output.txt");
  const result = spawnSync(process.execPath, [COLLECT_CLI, "stage"], {
    cwd: workspace,
    encoding: "utf8",
    env: {
      ...process.env,
      OPTED_IN: "true",
      STANDARDS_DIR: standards,
      REPOSITORY: "melodic-software/demo",
      TARGET_DIRS: target,
      GITHUB_OUTPUT: outputFile,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    fs.readFileSync(path.join(target, "glossary.md"), "utf8").includes("Own words."),
    "fallback must still stage repository glossary safely",
  );
  assert.match(result.stdout, /::notice::.*symlink/iu);
});

test("standards bridge covers default production path without CHANGED_FILES, RAW_FILE wiring, runtime fallback, and control-char hardening", () => {
  const baseStandardsFiles = {
    [SHARED_GLOSSARY]: "Shared org terms.\n",
    "components/glossary-policy/policy.json": JSON.stringify({
      glossaryFileName: "GLOSSARY.md",
      glossaryMapFileName: "GLOSSARY-MAP.md",
      additionalGlossaryPaths: [],
    }),
    "components/glossary-policy/lib/config.mjs": MOCK_STANDARDS_CONFIG_MJS,
    "components/glossary-policy/lib/stage-budget.mjs": MOCK_STANDARDS_STAGE_MJS,
  };

  const noChanged = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        additionalGlossaryPaths: ["contexts/a/GLOSSARY.md"],
      }),
      "GLOSSARY.md": "Root.\n",
      "contexts/a/GLOSSARY.md": "Context A.\n",
    },
    standardsFiles: baseStandardsFiles,
  });
  assert.ok(noChanged.glossary.includes("<!-- this repository: GLOSSARY.md -->"));
  assert.ok(noChanged.glossary.includes("<!-- this repository: contexts/a/GLOSSARY.md -->"));

  const docsFallback = runGlossaryStage({
    repositoryFiles: { "docs/glossary.md": "Fallback glossary.\n" },
    standardsFiles: baseStandardsFiles,
  });
  assert.ok(docsFallback.glossary.includes("<!-- this repository: docs/glossary.md -->"));

  const malformedRepo = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": "{bad json",
      "GLOSSARY.md": "Still staged.\n",
    },
    standardsFiles: baseStandardsFiles,
  });
  assert.ok(malformedRepo.glossary.includes("<!-- this repository: GLOSSARY.md -->"));
  assert.match(malformedRepo.stdout, /::notice::/u);

  const controlCharMap = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        glossaryMapPath: "GLOSSARY-MAP.md\n::error::injected",
      }),
      "GLOSSARY.md": "Own.\n",
      "GLOSSARY-MAP.md": `# Map\n\n## Contexts\n- [A](a/GLOSSARY.md)\n\n## Notes\n${"x".repeat(200)}`,
    },
    standardsFiles: baseStandardsFiles,
  });
  assert.ok(!controlCharMap.stdout.includes("\n::error::injected"));
  assert.match(
    controlCharMap.stdout,
    /::notice::.*ignoring glossaryMapPath with control characters/u,
  );

  const throwingStandards = {
    ...baseStandardsFiles,
    "components/glossary-policy/lib/stage-budget.mjs": `
      export async function stageGlossaries() {
        throw new Error("boom from standards");
      }
    `,
  };
  const runtimeFallback = runGlossaryStage({
    repositoryFiles: { "GLOSSARY.md": "Resilient glossary.\n" },
    standardsFiles: throwingStandards,
  });
  assert.ok(runtimeFallback.glossary.includes("Resilient glossary."));
  assert.match(runtimeFallback.stdout, /::notice::.*boom from standards/u);

  const rawDir = makeTemporaryDirectory("collect-glossary-raw-");
  const rawFile = path.join(rawDir, "pr-raw.tsv");
  fs.writeFileSync(
    rawFile,
    ":100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb M\0packages/billing/src/pay.ts\0",
  );
  const viaRawFile = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        glossaryMapPath: "./GLOSSARY-MAP.md",
        additionalGlossaryPaths: ["./docs/terms.md"],
      }),
      "docs/conventions/domain-driven-design.yaml": "glossary_file: docs/ddd-terms.md\n",
      "GLOSSARY.md": "Root.\n",
      "GLOSSARY-MAP.md": "# Map\n\n## Contexts\n- [Billing](packages/billing/GLOSSARY.md)\n",
      "docs/terms.md": "Explicit additional terms.\n",
      "docs/ddd-terms.md": "DDD terms.\n",
      "packages/billing/GLOSSARY.md": "Billing.\n",
      "packages/shipping/GLOSSARY.md": "Shipping.\n",
    },
    standardsFiles: baseStandardsFiles,
    env: { RAW_FILE: rawFile },
  });
  assert.ok(viaRawFile.glossary.includes("<!-- this repository: GLOSSARY-MAP.md -->"));
  assert.ok(viaRawFile.glossary.includes("<!-- this repository: docs/terms.md -->"));
  assert.ok(viaRawFile.glossary.includes("<!-- this repository: docs/ddd-terms.md -->"));
  assert.ok(viaRawFile.glossary.includes("<!-- this repository: packages/billing/GLOSSARY.md -->"));
  assert.ok(!viaRawFile.glossary.includes("packages/shipping/GLOSSARY.md"));
});
