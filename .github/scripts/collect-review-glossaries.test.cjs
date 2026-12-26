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
      {
        "GLOSSARY.md": "Own words.\n",
        "GLOSSARY-MAP.md": "Map links.\n",
        "docs/glossary.md": "Other words.\n",
      },
      `${SHARED_SECTION}\n<!-- this repository: GLOSSARY.md -->\n\nOwn words.\n\n<!-- this repository: GLOSSARY-MAP.md -->\n\nMap links.\n`,
    ],
    [
      {
        "GLOSSARY-MAP.md": "Map links.\n",
        "docs/glossary.md": "Other words.\n",
      },
      `${SHARED_SECTION}\n<!-- this repository: GLOSSARY-MAP.md -->\n\nMap links.\n`,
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
  assert.equal(glossary, "<!-- this repository: GLOSSARY.md -->\n\nOwn words.\n");
  assert.equal(outputs, "criteria-staged=false\ncriteria-mode=none\n");
});

test("a glossary that is missing, too long or unreadable leaves the rest of the review context as it is", () => {
  const standardsFiles = { [SHARED_GLOSSARY]: "Shared words.\n" };

  const missing = runGlossaryStage({});
  assert.equal(missing.glossary, null);
  assert.equal(missing.outputs, CRITERIA_OUTPUTS);

  const atLimit = runGlossaryStage({
    repositoryFiles: { "GLOSSARY.md": "a".repeat(8192) },
  });
  assert.ok(atLimit.glossary.endsWith(`${"a".repeat(8192)}\n`));

  const combinedAtLimit = runGlossaryStage({
    repositoryFiles: {
      "GLOSSARY.md": "a".repeat(4096),
      "GLOSSARY-MAP.md": "b".repeat(4096),
    },
  });
  assert.equal(
    combinedAtLimit.glossary,
    `<!-- this repository: GLOSSARY.md -->\n\n${"a".repeat(4096)}\n\n<!-- this repository: GLOSSARY-MAP.md -->\n\n${"b".repeat(4096)}\n`,
  );

  const combinedTooLong = runGlossaryStage({
    repositoryFiles: {
      "GLOSSARY.md": "a".repeat(8000),
      "GLOSSARY-MAP.md": "b".repeat(300),
    },
    standardsFiles,
  });
  assert.equal(
    combinedTooLong.glossary,
    `${SHARED_SECTION}\n<!-- this repository: GLOSSARY.md -->\n\n${"a".repeat(8000)}\n`,
  );
  assert.equal(combinedTooLong.outputs, CRITERIA_OUTPUTS);
  assert.match(
    combinedTooLong.stdout,
    /::notice::.*GLOSSARY-MAP\.md has 300 bytes \(total 8300 bytes\)/u,
  );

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
  const { runStage } = await import(pathToFileURL(COLLECT_CLI).href);
  const workspace = makeTemporaryDirectory("collect-glossary-link-");
  const target = makeTemporaryDirectory("collect-glossary-link-target-");
  const outside = makeTemporaryDirectory("collect-glossary-link-outside-");
  writeFile(path.join(outside, "secret.md"), "Secret.\n");
  writeFile(path.join(workspace, "REVIEW.md"), "# Repo Criteria\n");
  fs.symlinkSync(path.join(outside, "secret.md"), path.join(workspace, "GLOSSARY.md"));
  const result = runStage({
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
  const result = runStage({
    cwd: workspace,
    env: {
      REPOSITORY: "another-owner/demo",
      TARGET_DIRS: path.join(workspace, "missing"),
    },
  });
  assert.equal(result.mode, "none");
});
