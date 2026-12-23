"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const ACTION_DIR = path.join(
  REPO_ROOT,
  ".github/actions/resolve-run-checks-options",
);
const readYaml = (file) => parseWorkflow(fs.readFileSync(file, "utf8"));
const resolver = import(
  pathToFileURL(path.join(ACTION_DIR, "resolve.ts")).href
);

const fixture = import(
  pathToFileURL(path.join(ACTION_DIR, "check-defaults-fixture.ts")).href
);

const strictest = import(
  pathToFileURL(path.join(ACTION_DIR, "strictest-settings.ts")).href
);

const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();

const settings = (checks) => JSON.stringify({ schemaVersion: 1, checks });
const runChecks = (options) => ({
  "automation.json": settings({ runChecks: options }),
});

function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.rmSync(file, { force: true });
    if (content === null) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === "string") fs.writeFileSync(file, content);
    else fs.symlinkSync(content.symlink, file);
  }
}

function commit(dir, files) {
  writeFiles(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "--allow-empty", "-m", "change");
}

function newRepository(files) {
  const dir = makeTemporaryDirectory("run-checks-base-");
  git(dir, "init", "--quiet", "-b", "main");
  commit(dir, files);
  return dir;
}

async function resolveChange(baseFiles, headFiles, params = {}) {
  const dir = newRepository(baseFiles);
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFiles(dir, headFiles);
  const { resolveRunChecks } = await resolver;
  const { CHECK_DEFAULTS_FIXTURE: checkDefaults } = await fixture;
  return resolveRunChecks({
    rootDir: dir,
    baseRef: "main",
    checkDefaults,
    ...params,
  });
}

async function changedOutput(key, baseFiles, headFiles) {
  const { outputs } = await resolveChange(baseFiles, headFiles);
  return outputs[key];
}

const staticAnalysis = (outputs) =>
  JSON.parse(outputs["repo-code-static-analysis-options-json"]);

for (const [spelling, checks] of [
  ["runChecks", { runChecks: { gitleaks: false } }],
  ["tools", { tools: { gitleaks: false } }],
  [
    "staticAnalysis.tools",
    { staticAnalysis: { tools: { gitleaks: { enabled: false } } } },
  ],
]) {
  test(`a check switched off in the change through ${spelling} still runs`, async () => {
    const { outputs, keptFromBase } = await resolveChange(runChecks({}), {
      "automation.json": settings(checks),
    });
    assert.equal(outputs.gitleaks, "true");
    assert.deepEqual(keptFromBase, ['gitleaks is "true", not "false"']);
  });
}

test("the comment lint, line cap and ratchets cannot be switched off in the change", async () => {
  const { outputs } = await resolveChange(
    runChecks({}),
    runChecks({
      commentLint: false,
      maxFileLines: false,
      policyRatchets: false,
    }),
  );
  assert.equal(outputs["comment-lint"], "true");
  assert.equal(outputs["max-file-lines"], "true");
  assert.equal(outputs["policy-ratchets"], "true");
});

test("a static-analysis tool switched off in the change reaches its runner switched on", async () => {
  const { outputs } = await resolveChange(
    runChecks({}),
    runChecks({ knip: false, ruff: false }),
  );
  assert.equal(staticAnalysis(outputs)["knip-enabled"], "true");
  assert.equal(staticAnalysis(outputs)["ruff-enabled"], "true");
  assert.equal(outputs["repo-code-needs-standards"], "true");
});

test("a change that deletes automation.json is judged by the base settings", async () => {
  const { outputs } = await resolveChange(
    runChecks({ checkJsonschema: true, ruffMode: "enforcing" }),
    { "automation.json": null },
  );
  assert.equal(outputs["check-jsonschema"], "true");
  assert.equal(outputs["ruff-mode"], "enforcing");
});

test("the stricter mode of the two sides applies", async () => {
  const modes = ["advisory", "auto", "enforcing"];
  for (const [baseRank, base] of modes.entries()) {
    for (const [headRank, head] of modes.entries()) {
      const { outputs } = await resolveChange(
        { "automation.json": settings({ staticAnalysis: { mode: base } }) },
        { "automation.json": settings({ staticAnalysis: { mode: head } }) },
      );
      const stricter = modes[Math.max(baseRank, headRank)];
      assert.equal(outputs["ruff-mode"], stricter, `${base} -> ${head}`);
      assert.equal(staticAnalysis(outputs)["ruff-mode"], stricter);
    }
  }
});

test("an exclusion added in the change does not apply, and one it removes is gone", async () => {
  for (const [option, key, first, second] of [
    [
      "machineSpecificPathsExclude",
      "machine-specific-paths-exclude",
      ":(exclude)a/",
      ":(exclude)b/",
    ],
    [
      "commentHygieneExclude",
      "comment-hygiene-exclude",
      ":(exclude)a/",
      ":(exclude)b/",
    ],
    ["lycheeOfflineExclude", "lychee-offline-exclude", "^a/", "^b/"],
    ["typosExclude", "typos-exclude", "a/**", "b/**"],
    ["editorconfigExclude", "editorconfig-exclude", "^a/", "^b/"],
  ]) {
    const both = runChecks({ [option]: `${first} ${second}` });
    const one = runChecks({ [option]: first });
    assert.equal(await changedOutput(key, one, both), first, option);
    assert.equal(await changedOutput(key, both, one), first, option);
    assert.equal(await changedOutput(key, runChecks({}), one), "", option);
  }
});

test("a typos glob that puts files back holds from either side", async () => {
  for (const [base, head, effective] of [
    ["a/* !a/b.md", "a/*", "a/* !a/b.md"],
    ["a/* !a/b.md", "!a/b.md a/*", "a/* !a/b.md"],
    ["a/*", "a/* !a/b.md", "a/* !a/b.md"],
    ["a/* !a/b.md", "", "!a/b.md"],
    ["a/*", "**", ""],
  ]) {
    const exclusions = await changedOutput(
      "typos-exclude",
      runChecks({ typosExclude: base }),
      runChecks({ typosExclude: head }),
    );
    assert.equal(exclusions, effective, `${base} -> ${head}`);
  }
});

test("the typos paths of the base are still read when the change names fewer", async () => {
  for (const [base, head, effective] of [
    [{}, { typosPaths: "docs" }, ". docs"],
    [{ typosPaths: "" }, { typosPaths: "docs" }, ". docs"],
    [{ typosPaths: ". .changes" }, {}, ". .changes"],
    [{ typosPaths: "docs" }, { typosPaths: "docs src" }, "docs src"],
    [{ typosPaths: "docs" }, { typosPaths: "--force-exclude docs" }, "docs"],
  ]) {
    assert.equal(
      await changedOutput("typos-paths", runChecks(base), runChecks(head)),
      effective,
    );
  }
});

test("a path exclusion can be narrowed in one change but not moved or widened", async () => {
  for (const [option, key] of [
    ["machineSpecificPathsExclude", "machine-specific-paths-exclude"],
    ["commentHygieneExclude", "comment-hygiene-exclude"],
  ]) {
    for (const [base, head, accepted] of [
      [":(exclude)a/**", ":(exclude)a/b.sh :(exclude)a/c/**", true],
      [":(exclude)a/", ":(exclude)a/b.sh", true],
      [":(exclude)a", ":(exclude)a/b*.sh", true],
      [":(exclude)a/**", ":(exclude)ab/c.sh", false],
      [":(exclude)a/**", ":(exclude)a/../b.sh", false],
      [":(exclude)a/**", ":(exclude)**", false],
      [":(exclude)a/*.sh", ":(exclude)a/b.py", false],
      [":(exclude)a/b.sh", ":(exclude)a/**", false],
      [":(exclude)a/b.sh", ":(exclude)a/c.sh", false],
    ]) {
      const exclusions = await changedOutput(
        key,
        runChecks({ [option]: base }),
        runChecks({ [option]: head }),
      );
      assert.equal(exclusions, accepted ? head : "", `${base} -> ${head}`);
    }
  }
  assert.equal(
    await changedOutput(
      "lychee-offline-exclude",
      runChecks({ lycheeOfflineExclude: "a/" }),
      runChecks({ lycheeOfflineExclude: "a/b" }),
    ),
    "",
    "a regular expression cannot be compared by its prefix",
  );
});

test("Markdown globs can gain files but not lose them", async () => {
  const extra = (globs) => runChecks({ markdownExtraGlobs: globs });
  for (const [base, head, expected] of [
    ["", "docs/a.tmpl", "**/*.md docs/a.tmpl"],
    ["docs/a.tmpl", "", "**/*.md docs/a.tmpl"],
    ["", "!docs/**", "**/*.md"],
    ["", "#docs/**", "**/*.md"],
    ["", "{!docs/**,x.md}", "**/*.md"],
    ["", "--config lax.jsonc", "**/*.md lax.jsonc"],
    ["!a/** !b/**", "!a/**", "**/*.md !a/**"],
    ["!a/**", "a/keep.md", "**/*.md a/keep.md"],
  ]) {
    assert.equal(
      await changedOutput("markdown-globs", extra(base), extra(head)),
      expected,
      `${base} -> ${head}`,
    );
  }
  assert.equal(
    await changedOutput(
      "markdown-globs",
      runChecks({}),
      runChecks({ markdownGlobs: "docs/*.md" }),
    ),
    "**/*.md docs/*.md",
  );
});

test("extra shell files can gain files but not lose them or gain excluded codes", async () => {
  const shellcheckOptions = async (base, head) =>
    JSON.parse(
      await changedOutput(
        "shellcheck-options-json",
        runChecks(base),
        runChecks(head),
      ),
    );
  assert.deepEqual(
    await shellcheckOptions(
      { shellGlobs: ["dot_profile"], shellExtraExcludeCodes: "SC1090" },
      {
        shellGlobs: [
          "dot_bashrc",
          ":(glob)home/**",
          ":(exclude)dot_profile",
          ":(glob,exclude)dot_profile",
          ":(attr:x\\)y,exclude)dot_profile",
          ":!x",
          ":/!x",
        ],
        shellExtraExcludeCodes: "SC1090,SC2034",
      },
    ),
    {
      "extra-globs": "dot_profile\ndot_bashrc\n:(glob)home/**",
      "extra-exclude-codes": "SC1090",
    },
  );
  const firstUse = {
    shellGlobs: [":(glob)home/**"],
    shellExtraExcludeCodes: "SC1090",
  };
  assert.deepEqual(await shellcheckOptions({}, firstUse), {
    "extra-globs": ":(glob)home/**",
    "extra-exclude-codes": "SC1090",
  });
});

test("the comment ceiling can only fall, and the scan scope stays the base's", async () => {
  const repoScope = (ceiling) =>
    runChecks({ commentLintScope: "repo", commentLintMaxFindings: ceiling });
  const key = "comment-lint-max-findings";
  assert.equal(await changedOutput(key, repoScope(10), repoScope(50)), "10");
  assert.equal(await changedOutput(key, repoScope(10), repoScope(3)), "3");
  assert.equal(await changedOutput(key, repoScope(10), repoScope("")), "");
  assert.equal(await changedOutput(key, repoScope(10), runChecks({})), "10");
  assert.equal(await changedOutput(key, repoScope(""), repoScope(50)), "");
  for (const [base, head, expected] of [
    [runChecks({}), repoScope(9999), "diff"],
    [repoScope(10), runChecks({}), "repo"],
  ]) {
    assert.equal(
      await changedOutput("comment-lint-scope", base, head),
      expected,
    );
  }
});

test("an unset comment ceiling is no limit while the base lints only the change", async () => {
  const key = "comment-lint-max-findings";
  const ceiling = (value) => runChecks({ commentLintMaxFindings: value });
  for (const [base, head, expected] of [
    [runChecks({}), ceiling(31), "31"],
    [ceiling(31), ceiling(7), "7"],
    [ceiling(31), ceiling(500), "31"],
    [ceiling(31), runChecks({}), "31"],
    [ceiling(31), ceiling(""), "31"],
    [runChecks({}), runChecks({}), ""],
    [
      ceiling(31),
      runChecks({ commentLintScope: "repo", commentLintMaxFindings: 500 }),
      "31",
    ],
  ]) {
    assert.equal(await changedOutput(key, base, head), expected);
  }
  for (const [base, head] of [
    [runChecks({}), ceiling(31)],
    [ceiling(31), ceiling(7)],
  ]) {
    assert.deepEqual((await resolveChange(base, head)).keptFromBase, []);
  }
  assert.deepEqual(
    (await resolveChange(ceiling(31), ceiling(500))).keptFromBase,
    [`${key} is "31", not "500"`],
  );
});

test("the workflow audit's options can tighten but not loosen", async () => {
  const zizmor = (options) => runChecks({ zizmor: true, ...options });
  for (const [option, key, looser, stricter] of [
    ["zizmorFailOnSeverity", "zizmor-fail-on-severity", "never", "high"],
    ["zizmorFailOnSeverity", "zizmor-fail-on-severity", "high", "low"],
    [
      "zizmorRequireLockfile",
      "zizmor-require-lockfile",
      "false",
      "when-eligible",
    ],
    [
      "zizmorRequireLockfile",
      "zizmor-require-lockfile",
      "when-eligible",
      "true",
    ],
    ["workflowPolicies", "workflow-policies", "advisory", "enforcing"],
  ]) {
    const loose = zizmor({ [option]: looser });
    const strict = zizmor({ [option]: stricter });
    assert.equal(await changedOutput(key, loose, strict), stricter);
    assert.equal(await changedOutput(key, strict, loose), stricter);
  }
});

test("options that have no stricter side come from the base", async () => {
  const { outputs } = await resolveChange(
    runChecks({ zizmor: true, managedFilesGuard: true }),
    runChecks({
      zizmor: true,
      zizmorPaths: "docs",
      managedFilesGuard: true,
      managedFilesGuardStandardsRef: "old-branch",
    }),
  );
  assert.equal(outputs["zizmor-paths"], ".");
  assert.equal(outputs["managed-files-guard-standards-ref"], "main");
});

test("a check the base leaves off starts with the change's own settings", async () => {
  const { outputs, keptFromBase } = await resolveChange(
    {
      "automation.json": settings({
        staticAnalysis: {
          mode: "enforcing",
          tools: { ty: { enabled: false } },
        },
        runChecks: { commentHygiene: false },
      }),
    },
    {
      "automation.json": settings({
        staticAnalysis: {
          mode: "enforcing",
          tools: { ty: { enabled: true, mode: "auto" } },
        },
        runChecks: {
          commentHygiene: true,
          commentHygieneExclude: ":(exclude)vendor/",
        },
      }),
    },
  );
  assert.equal(outputs.ty, "true");
  assert.equal(outputs["ty-mode"], "auto");
  assert.equal(outputs["comment-hygiene-exclude"], ":(exclude)vendor/");
  assert.deepEqual(keptFromBase, []);
});

test("a check found from repository files follows the files in the change", async () => {
  const typescript = { "tsconfig.json": "{}", ...runChecks({}) };
  const optOut = runChecks({ tsc: false });
  assert.equal(await changedOutput("tsc", typescript, optOut), "true");
  assert.equal(
    await changedOutput("tsc", runChecks({ tsc: true }), optOut),
    "true",
    "a check the base names explicitly does not depend on file detection",
  );
});

test("a change that removes the config file a check is found by is told the check stops", async () => {
  for (const [check, file] of [
    ["tsc", "tsconfig.json"],
    ["pyright", "pyrightconfig.json"],
    ["dotnet-format", "global.json"],
  ]) {
    const base = { [file]: "{}", "app.csproj": "", ...runChecks({}) };
    for (const head of [
      { [file]: null },
      { [file]: null, ...runChecks({ [check]: false }) },
    ]) {
      const { outputs, removedConfigs } = await resolveChange(base, head);
      assert.equal(outputs[check], "false");
      assert.deepEqual(removedConfigs, [{ check, file }]);
    }
    const kept = await resolveChange(base, { "app.csproj": null });
    assert.deepEqual(kept.removedConfigs, []);
    const leftOff = await resolveChange(
      { ...base, ...runChecks({ [check]: false }) },
      { [file]: null },
    );
    assert.deepEqual(leftOff.removedConfigs, []);
  }
});

test("the JSON schema check cannot be dropped by moving or deleting its files", async () => {
  const dependabot = {
    checkJsonschema: true,
    checkJsonschemaFiles: ".github/dependabot.yml",
    checkJsonschemaBuiltinSchema: "vendor.dependabot",
  };
  const base = { ".github/dependabot.yml": "{}", ...runChecks(dependabot) };
  const files = "check-jsonschema-files";
  assert.equal(
    await changedOutput("check-jsonschema", base, runChecks({})),
    "true",
  );
  for (const moved of [{}, { ".github/dependabot.yaml": "invalid" }]) {
    const { outputs, keptFromBase } = await resolveChange(base, {
      ...runChecks({ checkJsonschema: false }),
      ".github/dependabot.yml": null,
      ...moved,
    });
    assert.equal(outputs["check-jsonschema"], "true");
    assert.equal(outputs[files], ".github/dependabot.yml");
    assert.ok(keptFromBase.includes('check-jsonschema is "true", not "false"'));
  }
  assert.equal(
    await changedOutput(
      files,
      base,
      runChecks({ ...dependabot, checkJsonschemaFiles: "other.yml" }),
    ),
    ".github/dependabot.yml other.yml",
  );
  const { outputs } = await resolveChange(
    base,
    runChecks({
      checkJsonschema: true,
      checkJsonschemaFiles: ".github/workflows/*.yml",
      checkJsonschemaBuiltinSchema: "vendor.github-workflows",
    }),
  );
  assert.equal(outputs[files], ".github/dependabot.yml");
  assert.equal(outputs["check-jsonschema-builtin-schema"], "vendor.dependabot");
});

test("a base without automation.json holds the change to the shipped defaults", async () => {
  const { outputs, baseSource } = await resolveChange(
    { "README.md": "" },
    runChecks({ gitleaks: false, checkJsonschema: true, ruffMode: "advisory" }),
  );
  assert.equal(outputs.gitleaks, "true");
  assert.equal(outputs["check-jsonschema"], "true");
  assert.equal(outputs["ruff-mode"], "enforcing");
  assert.match(baseSource, /^the shipped defaults, .* no automation\.json$/u);
});

test("the base file is found at its second path and at an explicit path", async () => {
  const loose = settings({
    runChecks: { typos: false, checkJsonschema: false },
  });
  const strict = settings({ runChecks: { checkJsonschema: true } });
  for (const [name, configPath] of [
    [".github/automation.json", "automation.json"],
    ["ci/checks.json", "./ci/checks.json"],
  ]) {
    const { outputs } = await resolveChange(
      { [name]: strict },
      { [name]: loose },
      { configPath },
    );
    assert.equal(outputs.typos, "true", name);
    assert.equal(outputs["check-jsonschema"], "true", name);
  }
});

const toolExclusions = (entries, tool = "yamllint") => ({
  "automation.json": settings({
    staticAnalysis: { tools: { [tool]: { exclude: entries } } },
  }),
});
const template = { glob: "template.yaml", reason: "a Go template" };

async function yamllintExclusions(baseFiles, headFiles) {
  const { outputs } = await resolveChange(baseFiles, headFiles);
  return JSON.parse(staticAnalysis(outputs)["yamllint-exclude"] ?? "[]");
}

test("a tool exclusion applies when both sides list its glob", async () => {
  const both = toolExclusions([template, { glob: "**", reason: "all" }]);
  const reworded = { ...template, reason: "rendered by chezmoi" };
  for (const [base, head, effective] of [
    [[template], both, [template]],
    [[template], toolExclusions([reworded]), [reworded]],
    [[template], toolExclusions([]), []],
    [[template], runChecks({}), []],
    [[], toolExclusions([template]), []],
  ]) {
    assert.deepEqual(
      await yamllintExclusions(toolExclusions(base), head),
      effective,
    );
  }
});

test("a tool exclusion that a change adds is named as waiting for the merge", async () => {
  const { keptFromBase } = await resolveChange(
    runChecks({}),
    toolExclusions([template]),
  );
  assert.deepEqual(keptFromBase, [
    `yamllint-exclude is "", not [{"glob":"template.yaml","reason":"a Go template"}]`,
  ]);
});

test("a base without automation.json takes the change's tool exclusions, an invalid base takes none", async () => {
  const head = toolExclusions([template]);
  assert.deepEqual(await yamllintExclusions({ "README.md": "" }, head), [
    template,
  ]);
  assert.deepEqual(
    await yamllintExclusions({ "automation.json": "{" }, head),
    [],
  );
});

test("a tool exclusion without a reason stops the run, in the change and in options-json", async () => {
  for (const exclusion of [
    { glob: "template.yaml" },
    { glob: "template.yaml", reason: "  " },
    { glob: " ", reason: "a Go template" },
    { ...template, note: "x" },
    "template.yaml",
  ]) {
    await assert.rejects(
      resolveChange(runChecks({}), toolExclusions([exclusion])),
      /^ConfigValidationError: automation\.json checks\.staticAnalysis\.tools\.yamllint\.exclude\[0\]: .*Fix: .*Not a fix: /u,
    );
    await assert.rejects(
      resolveChange({}, runChecks({}), {
        optionsJson: JSON.stringify({ "yamllint-exclude": [exclusion] }),
      }),
      /options-json "yamllint-exclude"\[0\]: /u,
    );
  }
});

test("options-json from the caller still decides over both sides", async () => {
  const { outputs, keptFromBase } = await resolveChange(
    runChecks({ typos: true }),
    runChecks({ typos: false }),
    { optionsJson: JSON.stringify({ typos: false, "ruff-mode": "advisory" }) },
  );
  assert.equal(outputs.typos, "false");
  assert.equal(outputs["ruff-mode"], "advisory");
  assert.deepEqual(keptFromBase, []);
});

test("a base file that is not a JSON object yields to the shipped defaults, so a change can repair it", async () => {
  for (const broken of ["{", "", "[]"]) {
    const { outputs, baseWarning } = await resolveChange(
      { "automation.json": broken },
      runChecks({ gitleaks: false }),
    );
    assert.equal(outputs.gitleaks, "true");
    assert.match(
      baseWarning,
      /^automation\.json on main must be .*whole file\. Fix: .*#when-a-check-itself-is-broken\. Not a fix: /u,
    );
  }
});

test("one invalid base setting leaves the others in force", async () => {
  const intended = {
    checkJsonschema: true,
    ruffMode: "enforcing",
    lycheeOffline: false,
    machineSpecificPathsExclude: ":(exclude)fixtures/",
  };
  const repaired = await resolveChange(
    runChecks({ ...intended, typos: "sometimes" }),
    runChecks(intended),
  );
  assert.equal(repaired.outputs.typos, "true");
  assert.equal(repaired.outputs["lychee-offline"], "false");
  assert.equal(
    repaired.outputs["machine-specific-paths-exclude"],
    ":(exclude)fixtures/",
  );
  assert.deepEqual(repaired.keptFromBase, []);
  assert.match(
    repaired.baseWarning,
    /^automation\.json on main has invalid settings: automation\.json "typos" must be a boolean\. .*Fix: .*Not a fix: /u,
  );

  const { outputs } = await resolveChange(
    runChecks({ ...intended, typos: "sometimes" }),
    runChecks({ typos: false, checkJsonschema: false, ruffMode: "advisory" }),
  );
  assert.equal(outputs.typos, "true");
  assert.equal(outputs["check-jsonschema"], "true");
  assert.equal(outputs["ruff-mode"], "enforcing");
});

test("a base file that cannot be read stops the run until the base itself is fixed", async () => {
  const linked = {
    "real.json": settings({}),
    "automation.json": { symlink: "real.json" },
  };
  await assert.rejects(
    resolveChange(linked, runChecks({})),
    /cannot read automation\.json as a regular file at refs\/remotes\/origin\/main.*Fix: .*Not a fix: /su,
  );
  await assert.rejects(
    resolveChange({}, {}, { baseRef: "never-fetched" }),
    /cannot read automation\.json as a regular file at refs\/remotes\/origin\/never-fetched/u,
  );
  const { outputs } = await resolveChange(runChecks({}), runChecks({}));
  assert.equal(outputs.gitleaks, "true");
});

test("no merge rule lets the change replace a stricter base value", async () => {
  const { MERGE_RULES, strictestSettings } = await strictest;
  const strictAndLoose = {
    "biome-include-plugins": ["true", "false"],
    "markdown-globs": ["**/*.md a.tmpl", "**/*.md"],
    "markdown-extra-globs": ["a.tmpl", ""],
    "shell-globs": ["dot_profile", ":(exclude)dot_profile"],
    "shell-extra-exclude-codes": ["", "SC2034"],
    "typos-exclude": ["a/* !a/b.md", "a/* b/*"],
    "typos-paths": [". .changes", "."],
    "editorconfig-exclude": ["", ".*"],
    "machine-specific-paths-exclude": ["", ":(exclude)a/"],
    "comment-hygiene-exclude": ["", ":(exclude)a/"],
    "lychee-offline-exclude": ["", ".*"],
    "comment-lint-scope": ["repo", "diff"],
    "comment-lint-max-findings": ["3", "50"],
    "check-jsonschema-files": ["a.yml b.yml", "a.yml"],
    "check-jsonschema-builtin-schema": ["vendor.dependabot", ""],
    "managed-files-guard-standards-ref": ["main", "old-branch"],
    "zizmor-paths": [".", "docs"],
    "zizmor-fail-on-severity": ["low", "never"],
    "zizmor-require-lockfile": ["true", "false"],
    "workflow-policies": ["enforcing", "advisory"],
    traceparent: ["00-a", "00-b"],
  };
  assert.deepEqual(
    Object.keys(strictAndLoose).sort(),
    Object.keys(MERGE_RULES).sort(),
  );
  for (const [key, [strict, loose]] of Object.entries(strictAndLoose)) {
    const on = {
      [MERGE_RULES[key].within]: "true",
      "comment-lint-scope": "repo",
    };
    const merged = strictestSettings(
      { ...on, [key]: strict },
      { ...on, [key]: loose },
    );
    assert.equal(merged[key], strict, key);
  }
});

test("a setting without a merge rule stops the run", async () => {
  const { strictestSettings } = await strictest;
  assert.throws(
    () => strictestSettings({ "new-paths": "a" }, { "new-paths": "b" }),
    /"new-paths" has no merge rule\. Fix: /u,
  );
});

function checkOut(origin, ref) {
  const workspace = makeTemporaryDirectory("run-checks-workspace-");
  const tracking = ref
    .replace("refs/pull/", "refs/remotes/pull/")
    .replace("refs/heads/", "refs/remotes/origin/");
  git(workspace, "init", "--quiet", "-b", "main");
  git(workspace, "remote", "add", "origin", pathToFileURL(origin).href);
  git(
    workspace,
    "fetch",
    "--quiet",
    "--no-tags",
    "--depth=1",
    "origin",
    `+${ref}:${tracking}`,
  );
  git(workspace, "checkout", "--quiet", "--force", tracking);
  return workspace;
}

function evaluate(expression, contexts) {
  for (const operand of expression.split("||")) {
    const value = operand
      .trim()
      .split(".")
      .reduce((node, key) => node?.[key], contexts);
    if (value) return value;
  }
  return "";
}

const interpolate = (text, contexts) =>
  String(text).replace(/\$\{\{(.*?)\}\}/gu, (_, expression) =>
    evaluate(expression, contexts),
  );

function runResolverAction(workspace, event) {
  const action = readYaml(path.join(ACTION_DIR, "action.yml"));
  const github = { server_url: "https://github.com", token: "", ...event };
  const inputs = Object.fromEntries(
    Object.entries(action.inputs).map(([name, input]) => [
      name,
      interpolate(input.default, { github }),
    ]),
  );
  const outputFile = path.join(
    makeTemporaryDirectory("run-checks-output-"),
    "output",
  );
  fs.writeFileSync(outputFile, "");
  let log = "";
  for (const step of action.runs.steps) {
    if (step.if) {
      assert.equal(step.if, `\${{ inputs.base-ref != '' }}`);
      if (inputs["base-ref"] === "") continue;
    }
    const env = Object.fromEntries(
      Object.entries(step.env ?? {}).map(([name, value]) => [
        name,
        interpolate(value, { github, inputs }),
      ]),
    );
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...GIT_ENV,
        ...env,
        GITHUB_ACTION_PATH: ACTION_DIR,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outputFile,
      },
    });
    log += result.stdout + result.stderr;
    if (result.status !== 0) return { ok: false, log };
  }
  const outputs = Object.fromEntries(
    fs
      .readFileSync(outputFile, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );
  return { ok: true, log, outputs };
}

const STRICT = {
  "tsconfig.json": "{}",
  ...runChecks({
    gitleaks: true,
    lycheeOffline: true,
    maxFileLines: true,
    maxFileLinesMode: "enforcing",
  }),
};
const LOOSENED = {
  "tsconfig.json": null,
  ...runChecks({
    gitleaks: false,
    maxFileLinesMode: "advisory",
    lycheeOfflineExclude: ".*",
  }),
};

function assertHeldToMain({ ok, log, outputs }) {
  assert.equal(ok, true, log);
  assert.equal(outputs.gitleaks, "true");
  assert.equal(outputs["max-file-lines-mode"], "enforcing");
  assert.equal(outputs["lychee-offline-exclude"], "");
  assert.match(
    log,
    /::notice::.*settings from automation\.json on main\. Until it merges, these apply: .*gitleaks is "true", not "false".*Fix: .*merge that edit on its own first, .*#a-change-cannot-loosen-its-own-checks\. Not a fix: .*#when-a-check-itself-is-broken/u,
  );
  assert.match(
    log,
    /::notice::.*tsconfig\.json is on the base branch but not in this change, so tsc does not run\. Fix: .*Not a fix: /u,
  );
}

function openPullRequest(origin, source) {
  git(origin, "checkout", "--quiet", "-b", "merge-commit", "main");
  git(origin, "fetch", "--quiet", source.repository, source.branch);
  git(origin, "merge", "--quiet", "--no-ff", "-m", "merge", "FETCH_HEAD");
  git(origin, "update-ref", "refs/pull/7/merge", "HEAD");
  git(origin, "checkout", "--quiet", "main");
  git(origin, "branch", "--quiet", "-D", "merge-commit");
}

test("on pull_request the action fetches the base branch and holds the change to it", () => {
  const origin = newRepository(STRICT);
  git(origin, "checkout", "--quiet", "-b", "change");
  commit(origin, LOOSENED);
  git(origin, "checkout", "--quiet", "main");
  openPullRequest(origin, { repository: origin, branch: "change" });
  const workspace = checkOut(origin, "refs/pull/7/merge");
  assertHeldToMain(runResolverAction(workspace, { base_ref: "main" }));
});

test("a fork's own main branch does not stand in for the base", () => {
  const origin = newRepository(STRICT);
  const fork = makeTemporaryDirectory("run-checks-fork-");
  git(fork, "clone", "--quiet", origin, ".");
  commit(fork, LOOSENED);
  openPullRequest(origin, { repository: fork, branch: "main" });
  const workspace = checkOut(origin, "refs/pull/7/merge");
  assertHeldToMain(runResolverAction(workspace, { base_ref: "main" }));
});

test("on merge_group the action reads the queue's target branch", () => {
  const origin = newRepository(STRICT);
  const queued = "gh-readonly-queue/main/pr-7-abc";
  git(origin, "checkout", "--quiet", "-b", queued);
  commit(origin, LOOSENED);
  git(origin, "checkout", "--quiet", "main");
  const workspace = checkOut(origin, `refs/heads/${queued}`);
  assertHeldToMain(
    runResolverAction(workspace, {
      event: { merge_group: { base_ref: "refs/heads/main" } },
    }),
  );
});

test("the settings a change sets apply once it is merged", () => {
  const origin = newRepository(LOOSENED);
  const workspace = checkOut(origin, "refs/heads/main");
  const { outputs, log } = runResolverAction(workspace, { event: {} });
  assert.equal(outputs.gitleaks, "false");
  assert.equal(outputs["max-file-lines-mode"], "advisory");
  assert.equal(log.includes("::notice::"), false);
});

test("a change that deletes the runner policy file is still held to the runner policy", async () => {
  const file = { ".github/runner-policy.json": "{}" };
  const removed = { ".github/runner-policy.json": null };
  const { outputs } = await resolveChange(file, removed);
  assert.equal(outputs["enforced-policies"], "runner-policy");
});

test("the action enforces the runner policy in a private repository", () => {
  const origin = newRepository(runChecks({}));
  const workspace = checkOut(origin, "refs/heads/main");
  for (const [repository, expected] of [
    [{ private: "true" }, "runner-policy"],
    [{ private: "false" }, ""],
    [undefined, ""],
  ]) {
    const { outputs } = runResolverAction(workspace, { event: { repository } });
    assert.equal(outputs["enforced-policies"], expected);
  }
});

test("the action fails when the base branch cannot be fetched", () => {
  const origin = newRepository(runChecks({}));
  const workspace = checkOut(origin, "refs/heads/main");
  const { ok, log } = runResolverAction(workspace, { base_ref: "deleted" });
  assert.equal(ok, false);
  assert.match(
    log,
    /::error::.*cannot fetch the base branch deleted\..*Fix: .*Not a fix: /u,
  );
});

const workflow = readYaml(
  path.join(REPO_ROOT, ".github/workflows/run-checks.yml"),
);
const jobSteps = (job) =>
  workflow.jobs[job].steps.flatMap((step) => step.parallel ?? [step]);

test("the comment lint, line cap and policy ratchets ignore the caller's path filter", () => {
  const conditions = Object.fromEntries(
    jobSteps("run-checks").map((step) => [step.id, step.if]),
  );
  for (const [id, option] of [
    ["comment_lint", "comment-lint"],
    ["max_file_lines", "max-file-lines"],
    ["policy_ratchets", "policy-ratchets"],
  ]) {
    assert.equal(
      conditions[id],
      `\${{ steps.opts.outputs.${option} == 'true' }}`,
    );
  }
  assert.match(conditions.gitleaks, /steps\.detect\.outputs\.skipped/u);
});

test("both jobs report a failure when their settings cannot be resolved", () => {
  for (const job of ["run-checks", "run-repo-code-checks"]) {
    const { env } = jobSteps(job).find((step) => step.id === "stage-outcome");
    assert.match(
      env.CONFIGURATION,
      /^\$\{\{ steps\.opts\.outcome == 'success' && .* \|\| 'failure' \}\}$/u,
      job,
    );
  }
});
