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
      ".github/glossary-policy.json": JSON.stringify({ maxTotalBytes: 8192 }),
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
    env: {
      REPOSITORY: "another-owner/demo",
      TARGET_DIRS: path.join(workspace, "missing"),
    },
  });
  assert.equal(result.mode, "none");
});

test("honors .github/glossary-policy.json additionalGlossaryPaths, mapMaxBytes, and maxTotalBytes", () => {
  const standardsFiles = { [SHARED_GLOSSARY]: "Shared words.\n" };
  const mapBody = `${"m".repeat(10356)}\n`;
  const extraFiles = {};
  const extraPaths = [];
  for (let i = 1; i <= 7; i += 1) {
    const rel = `contexts/ctx-${i}/GLOSSARY.md`;
    extraPaths.push(rel);
    extraFiles[rel] = `${String(i).repeat(4940)}\n`;
  }
  const staged = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        additionalGlossaryPaths: extraPaths,
      }),
      "GLOSSARY-MAP.md": mapBody,
      ...extraFiles,
    },
    standardsFiles,
  });
  assert.ok(staged.glossary.includes("<!-- this repository: GLOSSARY-MAP.md -->"));
  for (const rel of extraPaths) {
    assert.ok(
      staged.glossary.includes(`<!-- this repository: ${rel} -->`),
      `expected ${rel} to be staged`,
    );
  }
  assert.equal(staged.outputs, CRITERIA_OUTPUTS);
});

test("enforces mapMaxBytes and maxTotalBytes overrides and skips oversized or traversal entries cleanly", () => {
  const standardsFiles = { [SHARED_GLOSSARY]: "Shared words.\n" };
  const oversizedMap = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        mapMaxBytes: 100,
        additionalGlossaryPaths: ["contexts/a/GLOSSARY.md", "../escape.md"],
      }),
      "GLOSSARY-MAP.md": `${"m".repeat(101)}\n`,
      "contexts/a/GLOSSARY.md": "Context A terms.\n",
    },
    standardsFiles,
  });
  assert.ok(!oversizedMap.glossary.includes("<!-- this repository: GLOSSARY-MAP.md -->"));
  assert.ok(oversizedMap.glossary.includes("<!-- this repository: contexts/a/GLOSSARY.md -->"));
  assert.match(oversizedMap.stdout, /::notice::.*GLOSSARY-MAP\.md has 102 bytes/u);
  assert.match(oversizedMap.stdout, /::notice::.*Refusing parent traversal path/u);

  const totalCap = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        maxTotalBytes: 8200,
        additionalGlossaryPaths: ["contexts/a/GLOSSARY.md"],
      }),
      "GLOSSARY.md": "a".repeat(8000),
      "contexts/a/GLOSSARY.md": "b".repeat(300),
    },
    standardsFiles,
  });
  assert.ok(totalCap.glossary.includes("<!-- this repository: GLOSSARY.md -->"));
  assert.ok(!totalCap.glossary.includes("<!-- this repository: contexts/a/GLOSSARY.md -->"));
  assert.match(
    totalCap.stdout,
    /::notice::.*contexts\/a\/GLOSSARY\.md has 300 bytes \(total 8300 bytes\)/u,
  );
});

test("uses standards policy.json as base layer, isolates shared glossary from repo limits, and preserves docs/glossary.md fallback", () => {
  const standardsFiles = {
    [SHARED_GLOSSARY]: "Shared organization glossary terms.\n",
    "components/glossary-policy/policy.json": JSON.stringify({
      maxBytes: 8192,
      mapMaxBytes: 120,
      maxTotalBytes: 49152,
    }),
  };

  const standardsBaseEnforced = runGlossaryStage({
    repositoryFiles: { "GLOSSARY-MAP.md": "m".repeat(125) },
    standardsFiles,
  });
  assert.equal(
    standardsBaseEnforced.glossary,
    `<!-- melodic-software/standards: ${SHARED_GLOSSARY} -->\n\nShared organization glossary terms.\n`,
  );
  assert.match(
    standardsBaseEnforced.stdout,
    /::notice::.*GLOSSARY-MAP\.md has 125 bytes, more than the limit of 120/u,
  );

  const repoOverrideAndInvalidFallback = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        maxBytes: 10,
        mapMaxBytes: -5,
        additionalGlossaryPaths: [
          "../escape.md",
          "contexts/a/GLOSSARY.md",
          "bad\n::error::spoofed",
        ],
      }),
      "docs/glossary.md": "Short.\n",
      "contexts/a/GLOSSARY.md": "Tiny.\n",
    },
    standardsFiles,
  });
  assert.ok(
    repoOverrideAndInvalidFallback.glossary.includes(
      `<!-- melodic-software/standards: ${SHARED_GLOSSARY} -->\n\nShared organization glossary terms.\n`,
    ),
    "shared glossary must use base policy unaffected by low repo maxBytes",
  );
  assert.ok(
    repoOverrideAndInvalidFallback.glossary.includes("<!-- this repository: docs/glossary.md -->"),
    "docs/glossary.md fallback must still run when additionalGlossaryPaths are configured",
  );
  assert.ok(
    repoOverrideAndInvalidFallback.glossary.includes(
      "<!-- this repository: contexts/a/GLOSSARY.md -->",
    ),
    "valid additionalGlossaryPaths must append after docs/glossary.md fallback",
  );
  assert.match(
    repoOverrideAndInvalidFallback.stdout,
    /::notice::.*invalid mapMaxBytes in glossary policy; using 120/u,
  );
  assert.match(
    repoOverrideAndInvalidFallback.stdout,
    /::notice::.*ignoring additionalGlossaryPaths entry with control characters/u,
  );
  assert.ok(
    !repoOverrideAndInvalidFallback.stdout.includes("\n::error::spoofed"),
    "workflow command injection via control characters must be blocked/escaped",
  );

  const invalidJsonWithNewline = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": "{bad\n::error::injected",
      "GLOSSARY.md": "Own.\n",
    },
    standardsFiles,
  });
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

const MOCK_STANDARDS_STAGE_BUDGET_MJS = `
import path from "node:path";

export const STAGE_MODES = Object.freeze({ FULL: "full", COMPACT: "compact" });
export const OMISSION_REASONS = Object.freeze({
  OUT_OF_SCOPE: "no-changed-file-in-directory",
  MISSING: "missing",
  OVER_FILE_BUDGET: "over-file-budget",
  OVER_TOTAL_BUDGET: "over-total-budget",
});
export const STAGE_REASONS = Object.freeze({
  COMPLETE: "complete",
  BUDGET_LIMITED: "budget-limited",
  NO_GLOSSARIES: "no-glossaries",
});

function compactMap(content) {
  const idx = content.indexOf("## Contexts");
  if (idx === -1) return null;
  const end = content.indexOf("\\n## Notes", idx);
  return (end === -1 ? content.slice(idx) : content.slice(idx, end)).trimEnd() + "\\n";
}

export async function stageGlossaries({
  trackedPaths,
  changedFiles = [],
  config,
  readFilePort,
  maxTotalBytes = config.maxTotalBytes,
}) {
  const tracked = new Set(trackedPaths);
  const rootPath = config.glossaryFileName;
  const mapPath = config.glossaryMapPath || config.glossaryMapFileName;
  const staged = [];
  const omitted = [];
  let bytesUsed = 0;

  async function addFile(filePath, limit, compactFn) {
    const content = tracked.has(filePath) ? await readFilePort(filePath) : null;
    if (content === null) {
      omitted.push({ path: filePath, reason: OMISSION_REASONS.MISSING });
      return;
    }
    let mode = STAGE_MODES.FULL;
    let body = content;
    let bytes = Buffer.byteLength(body, "utf8");
    if ((bytes > limit || bytesUsed + bytes > maxTotalBytes) && compactFn) {
      const reduced = compactFn(content);
      if (reduced !== null) {
        mode = STAGE_MODES.COMPACT;
        body = reduced;
        bytes = Buffer.byteLength(body, "utf8");
      }
    }
    if (bytes > limit) {
      omitted.push({ path: filePath, reason: OMISSION_REASONS.OVER_FILE_BUDGET });
      return;
    }
    if (bytesUsed + bytes > maxTotalBytes) {
      omitted.push({ path: filePath, reason: OMISSION_REASONS.OVER_TOTAL_BUDGET });
      return;
    }
    staged.push({ path: filePath, content: body, mode });
    bytesUsed += bytes;
  }

  if (tracked.has(rootPath)) await addFile(rootPath, config.maxBytes);
  if (tracked.has(mapPath)) await addFile(mapPath, config.mapMaxBytes, compactMap);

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
      await addFile(p, config.maxBytes);
    } else {
      omitted.push({ path: p, reason: OMISSION_REASONS.OUT_OF_SCOPE });
    }
  }
  const budgetLimited = omitted.some(
    (o) =>
      o.reason === OMISSION_REASONS.OVER_FILE_BUDGET ||
      o.reason === OMISSION_REASONS.OVER_TOTAL_BUDGET,
  );
  return {
    staged,
    telemetry: {
      included: staged.map((s) => s.path),
      omitted,
      bytesUsed,
      reason: budgetLimited
        ? STAGE_REASONS.BUDGET_LIMITED
        : staged.length === 0
          ? STAGE_REASONS.NO_GLOSSARIES
          : STAGE_REASONS.COMPLETE,
    },
  };
}
`;

test("delegates to standards stage-budget for compact map fallback, CHANGED_FILES progressive disclosure, and DDD YAML", () => {
  const standardsFiles = {
    [SHARED_GLOSSARY]: "Shared org terms.\n",
    "components/glossary-policy/policy.json": JSON.stringify({
      glossaryFileName: "GLOSSARY.md",
      glossaryMapFileName: "GLOSSARY-MAP.md",
      maxBytes: 8192,
      mapMaxBytes: 120,
      maxTotalBytes: 49152,
      additionalGlossaryPaths: [],
    }),
    "components/glossary-policy/lib/config.mjs": MOCK_STANDARDS_CONFIG_MJS,
    "components/glossary-policy/lib/stage-budget.mjs": MOCK_STANDARDS_STAGE_BUDGET_MJS,
  };

  const oversizedStructuredMap = [
    "# Glossary Map",
    "",
    "## Contexts",
    "- [Billing](packages/billing/GLOSSARY.md)",
    "",
    "## Notes",
    "x".repeat(200),
    "",
  ].join("\n");

  const progressive = runGlossaryStage({
    repositoryFiles: {
      "GLOSSARY.md": "Root terms.\n",
      "GLOSSARY-MAP.md": oversizedStructuredMap,
      "packages/billing/GLOSSARY.md": "Billing terms.\n",
      "packages/shipping/GLOSSARY.md": "Shipping terms.\n",
      "docs/conventions/domain-driven-design.yaml": "glossary_file: docs/custom-glossary.md\n",
      "docs/custom-glossary.md": "DDD YAML glossary terms.\n",
    },
    standardsFiles,
    env: {
      CHANGED_FILES: "packages/billing/src/invoice.ts\ndocs/custom-glossary.md\n",
    },
  });

  assert.ok(progressive.glossary.includes("<!-- this repository: GLOSSARY.md -->"));
  assert.ok(
    progressive.glossary.includes("<!-- this repository: GLOSSARY-MAP.md -->"),
    "oversized map with Contexts section must fall back to compact mode instead of dropping",
  );
  assert.ok(
    progressive.glossary.includes("- [Billing](packages/billing/GLOSSARY.md)"),
    "compact map must preserve Contexts section",
  );
  assert.ok(
    !progressive.glossary.includes("x".repeat(100)),
    "compact map must omit oversized Notes section",
  );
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
  assert.match(progressive.stdout, /compact=GLOSSARY-MAP\.md/u);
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
      maxBytes: 120,
      mapMaxBytes: 120,
      maxTotalBytes: 49152,
      additionalGlossaryPaths: [],
    }),
    "components/glossary-policy/lib/config.mjs": MOCK_STANDARDS_CONFIG_MJS,
    "components/glossary-policy/lib/stage-budget.mjs": MOCK_STANDARDS_STAGE_BUDGET_MJS,
  };

  const noChanged = runGlossaryStage({
    repositoryFiles: {
      ".github/glossary-policy.json": JSON.stringify({
        additionalGlossaryPaths: ["contexts/a/GLOSSARY.md", "contexts/big/GLOSSARY.md"],
      }),
      "GLOSSARY.md": "Root.\n",
      "contexts/a/GLOSSARY.md": "Context A.\n",
      "contexts/big/GLOSSARY.md": "z".repeat(200),
    },
    standardsFiles: baseStandardsFiles,
  });
  assert.ok(noChanged.glossary.includes("<!-- this repository: GLOSSARY.md -->"));
  assert.ok(noChanged.glossary.includes("<!-- this repository: contexts/a/GLOSSARY.md -->"));
  assert.ok(!noChanged.glossary.includes("contexts/big/GLOSSARY.md"));
  assert.match(noChanged.stdout, /::notice::.*contexts\/big\/GLOSSARY\.md has 200 bytes/u);

  const docsFallback = runGlossaryStage({
    repositoryFiles: {
      "docs/glossary.md": "Fallback glossary.\n",
    },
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
      "GLOSSARY-MAP.md":
        "# Map\n\n## Contexts\n- [A](a/GLOSSARY.md)\n\n## Notes\n" + "x".repeat(200),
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
    repositoryFiles: {
      "GLOSSARY.md": "Resilient glossary.\n",
    },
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
