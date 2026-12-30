"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const {
  ACTION_DIR,
  REPO_ROOT,
  changedOutput,
  newRepository,
  readYaml,
  resolveChange,
  runChecks,
  settings,
  staticAnalysis,
  strictest,
} = require("./run-checks-settings-fixtures.cjs");
const { evaluateTemplate, readAssignments } = require("./actions-expression.cjs");
const { NO_GIT_CONFIG, commitFiles, git } = require("./git-fixtures.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

for (const [spelling, checks] of [
  ["runChecks", { runChecks: { gitleaks: false } }],
  ["staticAnalysis.tools", { staticAnalysis: { tools: { gitleaks: { enabled: false } } } }],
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
  const { outputs } = await resolveChange(runChecks({}), runChecks({ knip: false, ruff: false }));
  assert.equal(staticAnalysis(outputs)["knip-enabled"], "true");
  assert.equal(staticAnalysis(outputs)["ruff-enabled"], "true");
  assert.equal(outputs["repo-code-needs-standards"], "true");
});

test("a change that deletes automation.json is judged by the base settings", async () => {
  const { outputs } = await resolveChange(runChecks({ shfmt: true, ruffMode: "enforcing" }), {
    "automation.json": null,
  });
  assert.equal(outputs.shfmt, "true");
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

const policyExcludes = (exclude) => ({
  "automation.json": JSON.stringify({ conventions: { commentPolicy: { exclude } }, checks: {} }),
});

test("the comment policy of the base says which files the marker scan leaves out", async () => {
  const entry = (glob) => `:(exclude,glob)${glob}`;
  for (const [base, head, effective] of [
    [["a/**", "b/**"], ["a/**", "b/**"], `${entry("a/**")} ${entry("b/**")}`],
    [["a/**"], ["a/**", "b/**"], entry("a/**")],
    [["a/**", "b/**"], ["a/**"], entry("a/**")],
    [[], ["a/**"], ""],
    [["a/**"], ["a/b/**", "a/c.sh"], `${entry("a/b/**")} ${entry("a/c.sh")}`],
    [["a/b/**"], ["a/**"], ""],
    [["a/**"], ["ab/**"], ""],
    [{ glob: "a/**" }, ["a/**"], ""],
    [["my own/*.sh"], ["my-own/*.sh"], ""],
  ]) {
    const exclusions = await changedOutput(
      "comment-hygiene-exclude",
      policyExcludes(base),
      policyExcludes(head),
    );
    assert.equal(exclusions, effective, `${JSON.stringify(base)} -> ${JSON.stringify(head)}`);
  }
});

test("a glob with a space stops the run instead of excluding other files", async () => {
  await assert.rejects(
    resolveChange(policyExcludes([]), policyExcludes(["a/**", "my own/*.sh"])),
    /holds "my own\/\*\.sh", a glob with a space.*Fix: .*Not a fix: /su,
  );
});

test("commentHygieneExclude counts beside the comment policy, and only from the base", async () => {
  const key = "comment-hygiene-exclude";
  const old = { runChecks: { commentHygieneExclude: ":(exclude)a/" } };
  const oldOnly = { "automation.json": settings(old) };
  const withPolicy = {
    "automation.json": JSON.stringify({
      conventions: { commentPolicy: { exclude: ["b/**"] } },
      checks: old,
    }),
  };
  assert.equal(await changedOutput(key, oldOnly, oldOnly), ":(exclude)a/");
  assert.equal(await changedOutput(key, runChecks({}), oldOnly), "");
  assert.equal(
    await changedOutput(key, withPolicy, withPolicy),
    ":(exclude,glob)b/** :(exclude)a/",
  );
  assert.equal(
    await changedOutput(key, policyExcludes(["b/**"]), withPolicy),
    ":(exclude,glob)b/**",
  );
});

test("git leaves out exactly the files that the comment policy names", async () => {
  const left = ["my.sh", "own/deep/a.sh", "saved/a.js", "src/fixtures.sh", "src/saved/a.html"];
  const excluded = ["own/a.sh", "saved/a.html", "saved/x/a.html", ".github/x/fixtures/a.sh"];
  const policy = policyExcludes(["own/*.sh", "saved/**/*.html", ".github/**/fixtures/**"]);
  const files = Object.fromEntries([...left, ...excluded].map((file) => [file, "x"]));
  const dir = newRepository({ ...policy, ...files });
  const exclusions = await changedOutput("comment-hygiene-exclude", policy, policy);
  const listed = git(dir, "ls-files", "--", ...exclusions.split(" "));
  assert.deepEqual(new Set(listed.trim().split("\n")), new Set(["automation.json", ...left]));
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
    assert.equal(await changedOutput("typos-paths", runChecks(base), runChecks(head)), effective);
  }
});

test("a path exclusion can be narrowed in one change but not moved or widened", async () => {
  for (const [option, key] of [["machineSpecificPathsExclude", "machine-specific-paths-exclude"]]) {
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
    await changedOutput("markdown-globs", runChecks({}), runChecks({ markdownGlobs: "docs/*.md" })),
    "**/*.md docs/*.md",
  );
});

test("extra shell files can gain files but not lose them or gain excluded codes", async () => {
  const shellcheckOptions = async (base, head) =>
    JSON.parse(await changedOutput("shellcheck-options-json", runChecks(base), runChecks(head)));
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
    assert.equal(await changedOutput("comment-lint-scope", base, head), expected);
  }
});

test("an unset comment ceiling is no limit while the base lints only the change", async () => {
  const key = "comment-lint-max-findings";
  const ceiling = (value) => runChecks({ commentLintMaxFindings: value });
  const keptOver = (value) => `${key} is "31", not "${value}"`;
  for (const [base, head, expected, kept] of [
    [runChecks({}), ceiling(31), "31", []],
    [ceiling(31), ceiling(7), "7", []],
    [ceiling(31), ceiling(500), "31", [keptOver(500)]],
    [ceiling(31), runChecks({}), "31", [keptOver("")]],
    [ceiling(31), ceiling(""), "31", [keptOver("")]],
    [runChecks({}), runChecks({}), "", []],
    [
      ceiling(31),
      runChecks({ commentLintScope: "repo", commentLintMaxFindings: 500 }),
      "31",
      ['comment-lint-scope is "diff", not "repo"', keptOver(500)],
    ],
  ]) {
    const { outputs, keptFromBase } = await resolveChange(base, head);
    assert.equal(outputs[key], expected);
    assert.deepEqual(keptFromBase, kept);
  }
});

test("the mode of the workflow policies can tighten but not loosen", async () => {
  const advisory = runChecks({ workflowPolicies: "advisory" });
  const enforcing = runChecks({ workflowPolicies: "enforcing" });
  assert.equal(await changedOutput("workflow-policies", advisory, enforcing), "enforcing");
  assert.equal(await changedOutput("workflow-policies", enforcing, advisory), "enforcing");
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
      "automation.json": JSON.stringify({
        conventions: { commentPolicy: { exclude: ["vendor/**"] } },
        checks: {
          staticAnalysis: {
            mode: "enforcing",
            tools: { ty: { enabled: true, mode: "auto" } },
          },
          runChecks: { commentHygiene: true },
        },
      }),
    },
  );
  assert.equal(outputs.ty, "true");
  assert.equal(outputs["ty-mode"], "auto");
  assert.equal(outputs["comment-hygiene-exclude"], ":(exclude,glob)vendor/**");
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

const CONFIG_FOUND_CHECKS = [
  { check: "tsc", setting: "tsc", file: "tsconfig.json", input: "src/app.ts" },
  {
    check: "pyright",
    setting: "pyright",
    file: "pyrightconfig.json",
    input: "tools/app.py",
  },
  {
    check: "dotnet-format",
    setting: "dotnetFormat",
    file: "global.json",
    input: "src/app.csproj",
  },
];

test("a change that removes the config file a check is found by names a file the check would stop reading", async () => {
  for (const { check, setting, file, input } of CONFIG_FOUND_CHECKS) {
    const base = { [file]: "{}", [input]: "", ...runChecks({}) };
    for (const head of [
      { [file]: null },
      { [file]: null, ...runChecks({ [setting]: false }) },
      { [file]: null, ...runChecks({ [setting]: true }) },
    ]) {
      const { removedConfigs } = await resolveChange(base, head);
      assert.deepEqual(removedConfigs, [{ check, setting, file, input }]);
    }
    const withoutInputs = await resolveChange(base, {
      [file]: null,
      [input]: null,
    });
    assert.equal(withoutInputs.outputs[check], "false");
    assert.deepEqual(withoutInputs.removedConfigs, [{ check, setting, file, input: undefined }]);
    const kept = await resolveChange(base, { [input]: null });
    assert.deepEqual(kept.removedConfigs, []);
    const leftOff = await resolveChange(
      { ...base, ...runChecks({ [setting]: false }) },
      { [file]: null },
    );
    assert.deepEqual(leftOff.removedConfigs, []);
  }
});

test("JavaScript counts as code that tsc reads only when the removed tsconfig.json says so", async () => {
  for (const [tsconfig, input] of [
    ['{ "compilerOptions": { "allowJs": true } }', "app.js"],
    ['{ "compilerOptions": { "checkJs": true } }', "app.js"],
    ['{ "compilerOptions": { "allowJs": false } }', undefined],
  ]) {
    const base = { "tsconfig.json": tsconfig, "app.js": "", ...runChecks({}) };
    const { removedConfigs } = await resolveChange(base, {
      "tsconfig.json": null,
    });
    assert.equal(removedConfigs[0].input, input, tsconfig);
  }
});

test("a removed tsconfig.json only blocks on files covered by its files, include, and exclude", async () => {
  for (const [tsconfig, files, expected] of [
    ['{ "include": ["src"] }', { "scripts/tool.ts": "" }, undefined],
    ['{ "include": ["src"] }', { "scripts/tool.ts": "", "src/app.ts": "" }, "src/app.ts"],
    ['{ "files": ["src/entry.ts"] }', { "src/other.ts": "" }, undefined],
    [
      '{ "files": ["src/entry.ts"], "exclude": ["src"] }',
      { "src/entry.ts": "", "src/other.ts": "" },
      "src/entry.ts",
    ],
    [
      '{ "exclude": ["fixtures", "**/*.test.ts"] }',
      { "fixtures/sample.ts": "", "src/app.test.ts": "" },
      undefined,
    ],
    [
      '{ "exclude": ["fixtures", "**/*.test.ts"] }',
      { "fixtures/sample.ts": "", "src/app.ts": "" },
      "src/app.ts",
    ],
    ['{ "compilerOptions": { "outDir": "dist" } }', { "dist/index.d.ts": "" }, undefined],
    ['{ "compilerOptions": { "outDir": "." } }', { "src/app.ts": "" }, "src/app.ts"],
    ['{ "compilerOptions": { "outDir": "./" } }', { "src/app.ts": "" }, "src/app.ts"],
    ['{ "exclude": [""] }', { "src/app.ts": "" }, "src/app.ts"],
    ['{ "extends": "./base.json", "files": [] }', { "src/app.ts": "" }, "src/app.ts"],
    [`{ "include": ["$${"{configDir}"}/src"] }`, { "scripts/tool.ts": "" }, undefined],
    [`{ "include": ["$${"{configDir}"}/src"] }`, { "src/app.ts": "" }, "src/app.ts"],
  ]) {
    const base = { "tsconfig.json": tsconfig, ...files, ...runChecks({}) };
    const { removedConfigs } = await resolveChange(base, {
      "tsconfig.json": null,
    });
    assert.equal(removedConfigs[0].input, expected, tsconfig);
  }
});

test("a base without automation.json holds the change to the shipped defaults", async () => {
  const { outputs, baseSource } = await resolveChange(
    { "README.md": "" },
    runChecks({ gitleaks: false, shfmt: true, ruffMode: "advisory" }),
  );
  assert.equal(outputs.gitleaks, "true");
  assert.equal(outputs.shfmt, "true");
  assert.equal(outputs["ruff-mode"], "enforcing");
  assert.match(baseSource, /^the shipped defaults, .* no automation\.json$/u);
});

test("the base file is found at its second path and at an explicit path", async () => {
  const loose = settings({
    runChecks: { typos: false, shfmt: false },
  });
  const strict = settings({ runChecks: { shfmt: true } });
  for (const [name, configPath] of [
    [".github/automation.json", "automation.json"],
    ["ci/checks.json", "./ci/checks.json"],
  ]) {
    const { outputs } = await resolveChange({ [name]: strict }, { [name]: loose }, { configPath });
    assert.equal(outputs.typos, "true", name);
    assert.equal(outputs.shfmt, "true", name);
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
      /^automation\.json on main must be .*whole file\. Fix: .*break-glass issue within 24 hours\. Not a fix: /u,
    );
  }
});

test("one invalid base setting leaves the others in force", async () => {
  const intended = {
    shfmt: true,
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
  assert.equal(repaired.outputs["machine-specific-paths-exclude"], ":(exclude)fixtures/");
  assert.deepEqual(repaired.keptFromBase, []);
  assert.match(
    repaired.baseWarning,
    /^automation\.json on main has invalid settings: automation\.json "typos" must be a boolean\. .*Fix: .*Not a fix: /u,
  );

  const { outputs } = await resolveChange(
    runChecks({ ...intended, typos: "sometimes" }),
    runChecks({ typos: false, shfmt: false, ruffMode: "advisory" }),
  );
  assert.equal(outputs.typos, "true");
  assert.equal(outputs.shfmt, "true");
  assert.equal(outputs["ruff-mode"], "enforcing");
});

test("a base file that cannot be read stops the run until the base itself is fixed", async () => {
  const linked = {
    "real.json": settings({}),
    "automation.json": (file) => fs.symlinkSync("real.json", file),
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
    "managed-files-guard-standards-ref": ["main", "old-branch"],
    "zizmor-paths": [".", "docs"],
    "zizmor-fail-on-severity": ["low", "never"],
    "workflow-policies": ["enforcing", "advisory"],
    traceparent: ["00-a", "00-b"],
  };
  assert.deepEqual(new Set(Object.keys(strictAndLoose)), new Set(Object.keys(MERGE_RULES)));
  for (const [key, [strict, loose]] of Object.entries(strictAndLoose)) {
    const on = {
      [MERGE_RULES[key].within]: "true",
      "comment-lint-scope": "repo",
    };
    const merged = strictestSettings({ ...on, [key]: strict }, { ...on, [key]: loose });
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
  git(workspace, "fetch", "--quiet", "--no-tags", "--depth=1", "origin", `+${ref}:${tracking}`);
  git(workspace, "checkout", "--quiet", "--force", tracking);
  return workspace;
}

function runResolverAction(workspace, event) {
  const action = readYaml(path.join(ACTION_DIR, "action.yml"));
  const github = { server_url: "https://github.com", token: "", ...event };
  const inputs = Object.fromEntries(
    Object.entries(action.inputs).map(([name, input]) => [
      name,
      evaluateTemplate(input.default, { github }),
    ]),
  );
  const outputFile = path.join(makeTemporaryDirectory("run-checks-output-"), "output");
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
        evaluateTemplate(value, { github, inputs }),
      ]),
    );
    const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...NO_GIT_CONFIG,
        ...env,
        GITHUB_ACTION_PATH: ACTION_DIR,
        GITHUB_WORKSPACE: workspace,
        GITHUB_OUTPUT: outputFile,
      },
    });
    log += result.stdout + result.stderr;
    if (result.status !== 0) return { ok: false, log };
  }
  return {
    ok: true,
    log,
    outputs: readAssignments(fs.readFileSync(outputFile, "utf8")),
  };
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
    /::notice::.*settings from automation\.json on main\. Until it merges, these apply: .*gitleaks is "true", not "false".*Fix: .*merge that edit on its own first, .*Not a fix: .*#when-a-check-is-broken/u,
  );
  assert.match(
    log,
    /::notice::.*tsconfig\.json is on the base branch but not in this change, and no file that tsc reads is left, so tsc does not run\./u,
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
  commitFiles(origin, LOOSENED);
  git(origin, "checkout", "--quiet", "main");
  openPullRequest(origin, { repository: origin, branch: "change" });
  const workspace = checkOut(origin, "refs/pull/7/merge");
  assertHeldToMain(runResolverAction(workspace, { base_ref: "main" }));
});

test("the action fails when a change keeps the code and removes the config file its check is found by", () => {
  const code = { "src/app.ts": "" };
  const origin = newRepository({
    "tsconfig.json": "{}",
    ...code,
    ...runChecks({}),
  });
  git(origin, "checkout", "--quiet", "-b", "change");
  commitFiles(origin, { "tsconfig.json": null });
  const withoutConfig = checkOut(origin, "refs/heads/change");
  const { ok, log } = runResolverAction(withoutConfig, { base_ref: "main" });
  assert.equal(ok, false);
  assert.match(
    log,
    /::error::.*tsconfig\.json .*src\/app\.ts.* Fix: restore tsconfig\.json.*checks\.runChecks\.tsc.* Not a fix: /u,
  );
  commitFiles(origin, { "tsconfig.json": "{}" });
  const restored = checkOut(origin, "refs/heads/change");
  assert.equal(runResolverAction(restored, { base_ref: "main" }).ok, true);
  git(origin, "checkout", "--quiet", "main");
  commitFiles(origin, runChecks({ tsc: { enabled: false, reason: "owner-keep: test" } }));
  const switchedOffFirst = checkOut(origin, "refs/heads/main");
  git(switchedOffFirst, "rm", "--quiet", "tsconfig.json");
  assert.equal(runResolverAction(switchedOffFirst, { base_ref: "main" }).ok, true);
});

test("a fork's own main branch does not stand in for the base", () => {
  const origin = newRepository(STRICT);
  const fork = makeTemporaryDirectory("run-checks-fork-");
  git(fork, "clone", "--quiet", origin, ".");
  commitFiles(fork, LOOSENED);
  openPullRequest(origin, { repository: fork, branch: "main" });
  const workspace = checkOut(origin, "refs/pull/7/merge");
  assertHeldToMain(runResolverAction(workspace, { base_ref: "main" }));
});

test("on merge_group the action reads the queue's target branch", () => {
  const origin = newRepository(STRICT);
  const queued = "gh-readonly-queue/main/pr-7-abc";
  git(origin, "checkout", "--quiet", "-b", queued);
  commitFiles(origin, LOOSENED);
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
  assert.match(log, /::error::.*cannot fetch the base branch deleted\..*Fix: .*Not a fix: /u);
});

const workflow = readYaml(path.join(REPO_ROOT, ".github/workflows/run-checks.yml"));
const repoCodeWorkflow = readYaml(
  path.join(REPO_ROOT, ".github/workflows/_run-repo-code-checks.yml"),
);
const singleWorkflow = readYaml(path.join(REPO_ROOT, ".github/workflows/_run-checks-single.yml"));
const jobSteps = (job) => {
  const target =
    job === "run-repo-code-checks"
      ? repoCodeWorkflow.jobs[job]
      : job === "run-checks-single"
        ? singleWorkflow.jobs[job]
        : workflow.jobs[job];
  return target.steps.flatMap((step) => step.parallel ?? [step]);
};

test("the comment lint, line cap and policy ratchets ignore the caller's path filter", () => {
  for (const job of ["run-checks", "run-checks-single"]) {
    const conditions = Object.fromEntries(jobSteps(job).map((step) => [step.id, step.if]));
    for (const [id, option] of [
      ["comment_lint", "comment-lint"],
      ["max_file_lines", "max-file-lines"],
      ["policy_ratchets", "policy-ratchets"],
    ]) {
      assert.equal(
        conditions[id],
        `\${{ steps.opts.outputs.${option} == 'true' }}`,
        `${job}:${id}`,
      );
    }
    assert.match(conditions.gitleaks, /steps\.detect\.outputs\.skipped/u, job);
  }
});

test("all check jobs report a failure when their settings cannot be resolved", () => {
  for (const [job, stageId] of [
    ["run-checks", "stage-outcome"],
    ["run-repo-code-checks", "stage-outcome"],
    ["run-checks-single", "stage-core-outcome"],
    ["run-checks-single", "stage-outcome"],
  ]) {
    const stage = jobSteps(job).find((step) => step.id === stageId);
    assert.match(
      readAssignments(stage.with["computed-outcomes"]).configuration,
      /^\$\{\{ steps\.opts\.outcome == 'success' && .* \|\| 'failure' \}\}$/u,
      `${job}:${stageId}`,
    );
  }
});
