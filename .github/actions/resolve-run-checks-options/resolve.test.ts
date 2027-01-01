import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { STATIC_ANALYSIS_TOOLS } from "#automation-core/types";
import { STANDARDS_ROOT } from "#scripts/standards-checkout-fixture.cjs";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { CHECK_TOGGLES } from "./check-defaults.ts";
import { CHECK_DEFAULTS_FIXTURE } from "./check-defaults-fixture.ts";
import {
  formatGithubOutput,
  REPO_CODE_CHECKS,
  type ResolvedRunChecks,
  type ResolveRunChecksParams,
  resolveRunChecks,
  STANDARDS_READING_CHECKS,
} from "./resolve.ts";

const RESOLVE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "resolve.ts");

const resolveRunChecksOptions = (params: Partial<ResolveRunChecksParams>): Record<string, string> =>
  resolveRunChecks({ checkDefaults: CHECK_DEFAULTS_FIXTURE, ...params }).outputs;

function withTempRepo(files: Readonly<Record<string, string>>, fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resolve-run-checks-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("the runner policy is enforced in a private repository and where its file exists", () => {
  const POLICY = { ".github/runner-policy.json": "{}" };
  for (const [files, isPrivate, expected] of [
    [{}, false, ""],
    [{}, true, "runner-policy"],
    [POLICY, false, "runner-policy"],
    [POLICY, true, "runner-policy"],
  ] as const) {
    withTempRepo(files, (dir) => {
      const out = resolveRunChecksOptions({ rootDir: dir, isPrivate });
      assert.equal(out["enforced-policies"], expected);
    });
  }
});

test("defaults enable standard checks, keep opt-in checks disabled, and emit static-analysis payload", () => {
  withTempRepo({}, (dir) => {
    const out = resolveRunChecksOptions({ rootDir: dir });
    assert.equal(out.typos, "true");
    assert.equal(out.gitleaks, "true");
    assert.equal(out.markdown, "true");
    assert.equal(out["markdown-globs"], "**/*.md **/*.markdown");
    assert.equal(out["markdown-extra-globs"], "");
    assert.equal(out["shell-globs"], "");
    assert.equal(out["zizmor-paths"], ".");
    assert.equal(out["workflow-policies"], "enforcing");
    assert.equal(out["policy-ratchets-mode"], "auto");
    for (const tool of STATIC_ANALYSIS_TOOLS) assert.equal(out[tool], "true", tool);
    assert.equal(out["needs-standards"], "true");
    assert.equal(out["repo-code-needs-standards"], "true");

    const osv = JSON.parse(out["osv-scanner-options-json"] ?? "{}") as Record<string, string>;
    assert.equal(osv.tools, "osv-scanner");
    assert.equal(osv["osv-scanner-enabled"], "true");
    assert.equal(osv["biome-enabled"], undefined);

    const sa = JSON.parse(out["repo-code-static-analysis-options-json"] ?? "{}") as Record<
      string,
      string
    >;
    const repoCodeTools = STATIC_ANALYSIS_TOOLS.filter((tool) => tool !== "osv-scanner");
    assert.equal(sa.tools, repoCodeTools.join());
    assert.equal(sa["osv-scanner-enabled"], undefined);
    assert.equal(sa["ty-enabled"], "true");
    assert.equal(sa["hadolint-enabled"], "true");
    assert.equal(sa["yamllint-enabled"], "true");
    assert.equal(sa["tombi-enabled"], "true");
    assert.equal(sa["biome-include-plugins"], "true");
  });
});

test("a check that is off with a reason resolves like one that is false", () => {
  const off = {
    enabled: false,
    reason: "outside-limit: another step runs it: https://example.invalid/e",
  };
  withTempRepo(
    {
      "automation.json": JSON.stringify({
        schemaVersion: 1,
        checks: {
          runChecks: { typos: off, execBit: off },
          staticAnalysis: { tools: { knip: off } },
        },
      }),
    },
    (dir) => {
      const outputs = resolveRunChecksOptions({ rootDir: dir });
      for (const check of ["typos", "exec-bit", "knip"]) {
        assert.equal(outputs[check], "false", check);
      }
      const reversed = resolveRunChecksOptions({
        rootDir: dir,
        optionsJson: JSON.stringify({ typos: true }),
      });
      assert.equal(reversed.typos, "true");
    },
  );
});

test("only a repository that sets no mode or guard takes them from the shared defaults", () => {
  const guardOn = { "managed-files-guard": true };
  const osvAndBiome = (checks: unknown, options: unknown = {}): readonly (string | undefined)[] => {
    let modes: readonly (string | undefined)[] = [];
    withTempRepo({ "automation.json": JSON.stringify({ checks }) }, (dir) => {
      const out = resolveRunChecksOptions({ rootDir: dir, optionsJson: JSON.stringify(options) });
      modes = ["osv-scanner-mode", "biome-mode", "managed-files-guard"].map((key) => out[key]);
    });
    return modes;
  };
  const enforcing = { staticAnalysis: { mode: "enforcing" } };
  const biomeOnAuto = {
    staticAnalysis: { mode: "enforcing", tools: { biome: { mode: "auto" } } },
    runChecks: { biomeMode: "auto" },
  };
  const osvOnAuto = {
    staticAnalysis: {
      mode: "enforcing",
      tools: { "osv-scanner": { enabled: true, mode: "auto" } },
    },
    runChecks: { osvScannerMode: "auto" },
  };
  for (const [checks, options, expected] of [
    [enforcing, guardOn, ["enforcing", "enforcing", "true"]],
    [biomeOnAuto, guardOn, ["enforcing", "auto", "true"]],
    [osvOnAuto, {}, ["auto", "enforcing", "false"]],
    [{ runChecks: {} }, {}, ["enforcing", "enforcing", "false"]],
    [{}, { ...guardOn, "biome-mode": "auto" }, ["enforcing", "auto", "true"]],
  ] as const) {
    assert.deepEqual(osvAndBiome(checks, options), expected);
  }
});

test("a shared default for one tool holds until a repository sets a mode for that tool or for all", () => {
  const checkDefaults = {
    ...CHECK_DEFAULTS_FIXTURE,
    staticAnalysis: { mode: "enforcing", tools: { biome: { mode: "auto" } } },
  };
  for (const [staticAnalysis, expected] of [
    [undefined, ["auto", "enforcing"]],
    [{ mode: "enforcing" }, ["enforcing", "enforcing"]],
    [{ tools: { biome: { mode: "advisory" } } }, ["advisory", "enforcing"]],
  ] as const) {
    const document = JSON.stringify({ checks: { staticAnalysis } });
    withTempRepo({ "automation.json": document }, (dir) => {
      const out = resolveRunChecksOptions({ rootDir: dir, checkDefaults });
      assert.deepEqual([out["biome-mode"], out["ruff-mode"]], expected);
    });
  }
});

test("a toggle without a shared default is off until a repository switches it on", () => {
  const { typos: _, ...runChecks } = CHECK_DEFAULTS_FIXTURE.runChecks;
  const checkDefaults = { ...CHECK_DEFAULTS_FIXTURE, runChecks };
  const switchedOn = { checks: { runChecks: { typos: true } } };
  for (const [document, expected] of [
    [{}, "false"],
    [switchedOn, "true"],
  ] as const) {
    withTempRepo({ "automation.json": JSON.stringify(document) }, (dir) => {
      const resolved = resolveRunChecks({ rootDir: dir, checkDefaults });
      assert.equal(resolved.outputs.typos, expected);
      assert.deepEqual(resolved.togglesWithoutDefault, ["typos"]);
    });
  }
});

test("every shared default can be present, or be removed, which has the effect of false", () => {
  withTempRepo({}, (dir) => {
    for (const toggle of CHECK_TOGGLES) {
      const { [toggle]: _, ...others } = CHECK_DEFAULTS_FIXTURE.runChecks;
      const outputsWith = (runChecks: Readonly<Record<string, unknown>>) =>
        resolveRunChecksOptions({
          rootDir: dir,
          checkDefaults: { ...CHECK_DEFAULTS_FIXTURE, runChecks },
        });
      const removed = outputsWith(others);
      assert.deepEqual(removed, outputsWith({ ...others, [toggle]: false }), toggle);
      assert.notDeepEqual(removed, outputsWith({ ...others, [toggle]: true }), toggle);
    }
  });
});

test("precedence enforces options-json > automation.json > default and resolves config-path/traceparent/shellcheck-options-json", () => {
  withTempRepo(
    {
      "automation.json": JSON.stringify({
        schemaVersion: 1,
        checks: {
          ratchets: { mode: "advisory" },
          staticAnalysis: {
            mode: "advisory",
            tools: {
              ty: { enabled: false, mode: "enforcing" },
              hadolint: { enabled: false },
              biome: { includePlugins: false },
            },
          },
          runChecks: {
            commentLint: false,
            markdownExtraGlobs: ["docs/extra.md.tmpl"],
            shellGlobs: ["dot_bashrc", "dot_profile"],
            shellExtraExcludeCodes: "SC2034",
            maxFileLinesMode: "enforcing",
            tombi: false,
            yamllintMode: "enforcing",
          },
        },
      }),
      "custom/automation.json": JSON.stringify({
        schemaVersion: 1,
        checks: { runChecks: { typos: false } },
      }),
    },
    (dir) => {
      const fromAuto = resolveRunChecksOptions({ rootDir: dir });
      assert.equal(fromAuto["config-path"], "automation.json");
      assert.equal(fromAuto.traceparent, "");
      assert.equal(fromAuto["comment-lint"], "false");
      assert.equal(fromAuto["markdown-globs"], "**/*.md **/*.markdown docs/extra.md.tmpl");
      assert.equal(fromAuto["shell-globs"], "dot_bashrc\ndot_profile");
      assert.deepEqual(JSON.parse(fromAuto["shellcheck-options-json"] ?? "{}"), {
        "extra-globs": "dot_bashrc\ndot_profile",
        "extra-exclude-codes": "SC2034",
      });
      assert.equal(fromAuto["max-file-lines-mode"], "enforcing");
      assert.equal(
        fromAuto["policy-ratchets-mode"],
        "auto",
        "the ratchet mode in automation.json is left to check-policy-ratchets, which reads it at the base",
      );
      assert.equal(fromAuto.ty, "false");
      assert.equal(fromAuto["ty-mode"], "enforcing");
      assert.equal(fromAuto.hadolint, "false");
      assert.equal(fromAuto.tombi, "false");
      assert.equal(fromAuto["yamllint-mode"], "enforcing");
      assert.equal(fromAuto["biome-include-plugins"], "false");

      const fromOptions = resolveRunChecksOptions({
        rootDir: dir,
        optionsJson: JSON.stringify({
          "comment-lint": true,
          ty: true,
          "ty-mode": "advisory",
          "markdown-globs": "**/*.md custom.mdx",
          "policy-ratchets-mode": "enforcing",
          "biome-include-plugins": true,
          traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa01a902b7-01",
        }),
      });
      assert.equal(fromOptions["comment-lint"], "true");
      assert.equal(fromOptions.ty, "true");
      assert.equal(fromOptions["ty-mode"], "advisory");
      assert.equal(fromOptions["markdown-globs"], "**/*.md custom.mdx");
      assert.equal(fromOptions["policy-ratchets-mode"], "enforcing");
      assert.equal(fromOptions["max-file-lines-mode"], "enforcing");
      assert.equal(fromOptions["biome-include-plugins"], "true");
      assert.equal(
        fromOptions.traceparent,
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa01a902b7-01",
      );

      const fromCustomConfig = resolveRunChecksOptions({
        rootDir: dir,
        optionsJson: JSON.stringify({ "config-path": "custom/automation.json" }),
      });
      assert.equal(fromCustomConfig["config-path"], "custom/automation.json");
      assert.equal(fromCustomConfig.typos, "false");
    },
  );
});

test("no automation.json spelling sets policy-ratchets-mode", () => {
  const spellings = [
    { ratchets: { mode: "advisory" } },
    { runChecks: { policyRatchetsMode: "advisory" } },
    { runChecks: { "policy-ratchets-mode": "advisory" } },
    { staticAnalysis: { tools: { "policy-ratchets": { mode: "advisory" } } } },
    { staticAnalysis: { tools: { policyRatchets: { mode: "advisory" } } } },
  ];
  for (const checks of spellings) {
    withTempRepo({ "automation.json": JSON.stringify({ schemaVersion: 1, checks }) }, (dir) => {
      const out = resolveRunChecksOptions({ rootDir: dir, configPath: "automation.json" });
      assert.equal(out["policy-ratchets-mode"], "auto", JSON.stringify(checks));
    });
  }
});

test("no automation.json spelling turns the workflow audit off", () => {
  const spellings = [
    { runChecks: { zizmor: false } },
    { runChecks: { zizmor: { enabled: false, reason: "owner-keep: a test" } } },
    { runChecks: { zizmorEnabled: false } },
    { staticAnalysis: { tools: { zizmor: { enabled: false } } } },
  ];
  for (const checks of spellings) {
    withTempRepo({ "automation.json": JSON.stringify({ schemaVersion: 1, checks }) }, (dir) => {
      const { outputs, unexplainedSwitches } = resolveRunChecks({
        checkDefaults: CHECK_DEFAULTS_FIXTURE,
        rootDir: dir,
      });
      assert.equal(outputs.zizmor, "true", JSON.stringify(checks));
      assert.deepEqual(unexplainedSwitches, [], JSON.stringify(checks));
    });
  }
});

test("only the calling workflow sets the options that the automation.json schema refuses", () => {
  const options = {
    managedFilesGuard: true,
    managedFilesGuardStandardsRef: "other-branch",
    zizmorPaths: "docs",
    zizmorFailOnSeverity: "never",
  };
  const automation = JSON.stringify({ schemaVersion: 1, checks: { runChecks: options } });
  withTempRepo({ "automation.json": automation }, (dir) => {
    const settings = { rootDir: dir, checkDefaults: CHECK_DEFAULTS_FIXTURE };
    const fromFile = resolveRunChecksOptions(settings);
    const fromOptions = resolveRunChecksOptions({
      ...settings,
      optionsJson: JSON.stringify(options),
    });
    for (const [key, byDefault, fromCaller] of [
      ["managed-files-guard", "false", "true"],
      ["managed-files-guard-standards-ref", "main", "other-branch"],
      ["zizmor-paths", ".", "docs"],
      ["zizmor-fail-on-severity", "low", "never"],
    ] as const) {
      assert.equal(fromFile[key], byDefault, key);
      assert.equal(fromOptions[key], fromCaller, key);
    }
  });
});

test("typos and editorconfig options stay empty by default and reach their actions when set", () => {
  withTempRepo({}, (dir) => {
    const out = resolveRunChecksOptions({ rootDir: dir });
    assert.equal(out["typos-exclude"], "");
    assert.equal(out["typos-paths"], ".");
    assert.equal(out["typos-options-json"], "{}");
    assert.equal(out["editorconfig-exclude"], "");
  });
  const runChecks = {
    typosExclude: "vendor/** !vendor/ours.md",
    typosPaths: ". .changes",
    editorconfigExclude: "(^|/)fixtures/ \\.dot$",
  };
  withTempRepo({ "automation.json": JSON.stringify({ checks: { runChecks } }) }, (dir) => {
    const out = resolveRunChecksOptions({ rootDir: dir });
    assert.deepEqual(JSON.parse(out["typos-options-json"] ?? ""), {
      paths: ". .changes",
      exclude: "vendor/** !vendor/ours.md",
    });
    assert.equal(out["editorconfig-exclude"], "(^|/)fixtures/|\\.dot$");
    const overridden = resolveRunChecksOptions({
      rootDir: dir,
      optionsJson: JSON.stringify({ "typos-exclude": "", "typos-paths": " " }),
    });
    assert.equal(overridden["typos-options-json"], "{}");
  });
});

test("each job needs standards exactly when one of its standards-reading checks is on", () => {
  assert.ok(
    STANDARDS_READING_CHECKS.includes("policy-ratchets"),
    "policy-ratchets must be tracked in STANDARDS_READING_CHECKS",
  );
  withTempRepo({}, (dir) => {
    const allOff: Record<string, boolean> = {};
    for (const check of STANDARDS_READING_CHECKS) {
      allOff[check] = false;
    }
    const none = resolveRunChecksOptions({ rootDir: dir, optionsJson: JSON.stringify(allOff) });
    assert.equal(none["needs-standards"], "false");
    assert.equal(none["repo-code-needs-standards"], "false");

    for (const check of STANDARDS_READING_CHECKS) {
      const single = resolveRunChecksOptions({
        rootDir: dir,
        optionsJson: JSON.stringify({ ...allOff, [check]: true }),
      });
      const inRepoCodeJob = REPO_CODE_CHECKS.includes(check);
      assert.equal(single["needs-standards"], String(!inRepoCodeJob), check);
      assert.equal(single["repo-code-needs-standards"], String(inRepoCodeJob), check);
    }
  });
});

test("only the dependency scan runs outside the job for checks that can run repository code", () => {
  assert.deepEqual(
    STATIC_ANALYSIS_TOOLS.filter((tool) => !REPO_CODE_CHECKS.includes(tool)),
    ["osv-scanner"],
  );
});

test("optional repo-code checks auto-detect from repo files and honor automation.json opt-out", () => {
  withTempRepo({}, (dir) => {
    const empty = resolveRunChecksOptions({ rootDir: dir });
    assert.equal(empty.tsc, "false");
    assert.equal(empty.pyright, "false");
    assert.equal(empty.shfmt, "false");
    assert.equal(empty.psscriptanalyzer, "false");
    assert.equal(empty["dotnet-format"], "false");
    assert.equal(empty["comment-lint-scope"], "diff");
    assert.equal(empty["comment-lint-max-findings"], "");
  });

  withTempRepo(
    {
      "tsconfig.json": "{}",
      "pyrightconfig.json": "{}",
      "scripts/check.sh": "#!/usr/bin/env bash\n",
      "global.json": '{"sdk":{"version":"10.0.100"}}',
      "src/App.csproj": "<Project />",
    },
    (dir) => {
      const detected = resolveRunChecksOptions({ rootDir: dir });
      assert.equal(detected.tsc, "true");
      assert.equal(detected.pyright, "true");
      assert.equal(detected.shfmt, "true");
      assert.equal(detected["dotnet-format"], "true");
    },
  );

  withTempRepo(
    {
      "tsconfig.json": "{}",
      "pyrightconfig.json": "{}",
      "scripts/check.sh": "#!/usr/bin/env bash\n",
      "Deploy.ps1": "",
      "global.json": '{"sdk":{"version":"10.0.100"}}',
      "App.sln": "",
      "automation.json": JSON.stringify({
        schemaVersion: 1,
        checks: {
          runChecks: {
            tsc: false,
            pyright: false,
            shfmt: false,
            psscriptanalyzer: false,
            dotnetFormat: false,
            commentLintScope: "repo",
            commentLintMaxFindings: 12,
          },
        },
      }),
    },
    (dir) => {
      const optedOut = resolveRunChecksOptions({ rootDir: dir });
      assert.equal(optedOut.tsc, "false");
      assert.equal(optedOut.pyright, "false");
      assert.equal(optedOut.shfmt, "false");
      assert.equal(optedOut.psscriptanalyzer, "false");
      assert.equal(optedOut["dotnet-format"], "false");
      assert.equal(optedOut["comment-lint-scope"], "repo");
      assert.equal(optedOut["comment-lint-max-findings"], "12");

      const overridden = resolveRunChecksOptions({
        rootDir: dir,
        optionsJson: JSON.stringify({
          tsc: true,
          "comment-lint-scope": "diff",
          "comment-lint-max-findings": "",
        }),
      });
      assert.equal(overridden.tsc, "true");
      assert.equal(overridden["comment-lint-scope"], "diff");
      assert.equal(overridden["comment-lint-max-findings"], "");
    },
  );

  withTempRepo({ "global.json": '{"sdk":{"version":"10.0.100"}}' }, (dir) => {
    const globalJsonOnly = resolveRunChecksOptions({ rootDir: dir });
    assert.equal(
      globalJsonOnly["dotnet-format"],
      "false",
      "global.json without .sln/.slnx/.csproj must not activate dotnet-format",
    );
  });
});

function resolveInRepository(
  files: Readonly<Record<string, string>>,
  untracked: Readonly<Record<string, string>> = {},
  baseRef = "",
): ResolvedRunChecks {
  let resolved: ResolvedRunChecks | undefined;
  withTempRepo({ ...files, ...untracked }, (dir) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
    git("init", "--quiet");
    git("add", "--", ...Object.keys(files));
    if (baseRef !== "") {
      const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@noreply.github.com"];
      git(...author, "commit", "--no-gpg-sign", "--quiet", "--message", "base");
      git("update-ref", `refs/remotes/origin/${baseRef}`, "HEAD");
    }
    resolved = resolveRunChecks({ checkDefaults: CHECK_DEFAULTS_FIXTURE, rootDir: dir, baseRef });
  });
  assert.ok(resolved);
  return resolved;
}

const checkSwitchFor = (
  check: string,
  ...repository: Parameters<typeof resolveInRepository>
): string | undefined => resolveInRepository(...repository).outputs[check];

test("a tracked PowerShell file switches psscriptanalyzer on, and automation.json can switch it off", () => {
  const optOut = JSON.stringify({ checks: { runChecks: { psscriptanalyzer: false } } });
  for (const file of ["a/b/c/d/bin/Deploy.ps1", "Tools.psm1", "UPPER.PS1", "lib/Tools.psd1"]) {
    assert.equal(checkSwitchFor("psscriptanalyzer", { [file]: "" }), "true", file);
    assert.equal(
      checkSwitchFor("psscriptanalyzer", { [file]: "", "automation.json": optOut }),
      "false",
      file,
    );
  }
  for (const [files, untracked] of [
    [{ "PSScriptAnalyzerSettings.psd1": "@{}" }, {}],
    [{ "README.md": "" }, { "Generated.ps1": "" }],
  ] as const) {
    assert.equal(checkSwitchFor("psscriptanalyzer", files, untracked), "false");
  }
});

test("a tracked shell file switches shfmt on at any depth and without an extension", () => {
  const checkout = makeTemporaryDirectory("resolve-standards-");
  const rule = "components/lefthook/lib/shell-files.sh";
  fs.mkdirSync(path.join(checkout, path.dirname(rule)), { recursive: true });
  fs.copyFileSync(path.join(STANDARDS_ROOT, rule), path.join(checkout, rule));
  fs.mkdirSync(path.join(checkout, ".git"));
  process.env.STANDARDS_DIR = checkout;
  for (const [files, untracked, expected] of [
    [{ "a/b/c/d/e/run.sh": "" }, {}, "true"],
    [{ "a/b/c/d/e/run.bash": "" }, {}, "true"],
    [{ LICENSE: "MIT\n", "bin/tool": "#!/usr/bin/env bash\n" }, {}, "true"],
    [{ LICENSE: "MIT\n", "bin/tool": "#!/usr/bin/env node\n" }, {}, "false"],
    [{ "README.md": "" }, { "generated.sh": "", generated: "#!/bin/sh\n" }, "false"],
  ] as const) {
    assert.equal(checkSwitchFor("shfmt", files, untracked), expected, JSON.stringify(files));
  }
});

test("the rule for shell files never comes from the judged repository", () => {
  const given = process.env.STANDARDS_DIR;
  const files = {
    LICENSE: "MIT\n",
    "components/lefthook/lib/shell-files.sh": "echo planted >&2\n",
  };
  const onlyLicense = { "src/LICENSE": "MIT\n" };
  try {
    for (const standards of [undefined, "", ".", makeTemporaryDirectory("resolve-empty-")]) {
      if (standards === undefined) delete process.env.STANDARDS_DIR;
      else process.env.STANDARDS_DIR = standards;
      assert.throws(
        () => checkSwitchFor("shfmt", onlyLicense, files),
        /holds no components.*Fix: /u,
      );
    }
  } finally {
    if (given === undefined) delete process.env.STANDARDS_DIR;
    else process.env.STANDARDS_DIR = given;
  }
});

test("a setting for shfmt is used without reading standards", () => {
  const given = process.env.STANDARDS_DIR;
  const notAFolder = path.join(makeTemporaryDirectory("resolve-no-standards-"), "file");
  fs.writeFileSync(notAFolder, "");
  process.env.STANDARDS_DIR = notAFolder;
  try {
    for (const shfmt of [true, false]) {
      const setting = JSON.stringify({ checks: { runChecks: { shfmt, tsc: false } } });
      const files = { LICENSE: "MIT\n", "automation.json": setting };
      for (const baseRef of ["", "main"]) {
        const { outputs, baseWarning } = resolveInRepository(files, {}, baseRef);
        assert.deepEqual([outputs.shfmt, baseWarning], [String(shfmt), ""], baseRef);
      }
    }
    assert.throws(() => checkSwitchFor("shfmt", { LICENSE: "MIT\n" }));
  } finally {
    if (given === undefined) delete process.env.STANDARDS_DIR;
    else process.env.STANDARDS_DIR = given;
  }
});

for (const eventName of ["schedule", "workflow_dispatch"]) {
  test(`a ${eventName} run judges the whole repository`, () => {
    const resolve = (checks: object, options: unknown = {}) => {
      let outputs: Record<string, string> = {};
      const document = { checks: { staticAnalysis: { mode: "auto" }, ...checks } };
      withTempRepo({ "automation.json": JSON.stringify(document) }, (dir) => {
        outputs = resolveRunChecksOptions({
          rootDir: dir,
          eventName,
          optionsJson: JSON.stringify(options),
        });
      });
      const osv = JSON.parse(outputs["osv-scanner-options-json"] ?? "{}") as Record<string, string>;
      return {
        scope: outputs["comment-lint-scope"],
        ceiling: outputs["comment-lint-max-findings"],
        osv: osv["osv-scanner-mode"],
        biome: outputs["biome-mode"],
      };
    };
    const wholeRepository = { scope: "repo", osv: "enforcing", biome: "auto" };
    assert.deepEqual(resolve({}), { ...wholeRepository, ceiling: "unlimited" });
    for (const ceiling of [0, 12]) {
      assert.deepEqual(resolve({ runChecks: { commentLintMaxFindings: ceiling } }), {
        ...wholeRepository,
        ceiling: String(ceiling),
      });
    }
    assert.equal(
      resolve({ runChecks: { commentLintScope: "repo" } }).ceiling,
      "",
      "a repository that chose the whole-repository scan keeps failing on any finding",
    );
    assert.equal(resolve({ runChecks: { osvScannerMode: "advisory" } }).osv, "advisory");
    assert.equal(resolve({}, { "osv-scanner-mode": "auto" }).osv, "enforcing");
  });
}

test("a run that judges a change keeps the diff scope and the osv-scanner mode", () => {
  withTempRepo(
    {
      "automation.json": JSON.stringify({
        checks: { staticAnalysis: { mode: "auto" }, runChecks: { commentLintMaxFindings: 12 } },
      }),
    },
    (dir) => {
      const withoutEvent = resolveRunChecksOptions({ rootDir: dir });
      assert.equal(withoutEvent["comment-lint-scope"], "diff");
      assert.equal(withoutEvent["osv-scanner-mode"], "auto");
      for (const eventName of ["pull_request", "merge_group", "push"]) {
        assert.deepEqual(
          resolveRunChecksOptions({ rootDir: dir, eventName }),
          withoutEvent,
          eventName,
        );
      }
    },
  );
});

test("resolver fails closed on invalid JSON, invalid mode, and secret keys", () => {
  withTempRepo({}, (dir) => {
    assert.throws(
      () => resolveRunChecksOptions({ rootDir: dir, optionsJson: "{bad" }),
      /options-json must be valid JSON/u,
    );
    assert.throws(
      () =>
        resolveRunChecksOptions({ rootDir: dir, optionsJson: JSON.stringify({ token: "secret" }) }),
      /Secret input "token"/u,
    );
    assert.throws(
      () =>
        resolveRunChecksOptions({
          rootDir: dir,
          optionsJson: JSON.stringify({ "ty-mode": "bogus" }),
        }),
      /must be auto, enforcing, or advisory/u,
    );
  });
});

test("CLI writes single-line and multiline outputs cleanly to GITHUB_OUTPUT", () => {
  withTempRepo(
    {
      "automation.json": JSON.stringify({
        schemaVersion: 1,
        checks: { runChecks: { shellGlobs: ["dot_bashrc", "dot_zshrc"], ty: false } },
      }),
    },
    (dir) => {
      const outputFile = path.join(dir, "github.out");
      fs.writeFileSync(outputFile, "", "utf8");
      execFileSync(process.execPath, [RESOLVE_PATH], {
        env: {
          PATH: process.env.PATH,
          GITHUB_WORKSPACE: dir,
          GITHUB_OUTPUT: outputFile,
          CONFIG_PATH: "automation.json",
          GITHUB_EVENT_NAME: "schedule",
          OPTIONS_JSON: JSON.stringify({ hadolint: false }),
          STANDARDS_DIR: STANDARDS_ROOT,
        },
        encoding: "utf8",
      });
      const written = fs.readFileSync(outputFile, "utf8");
      assert.match(written, /^ty=false$/mu);
      assert.match(written, /^comment-lint-scope=repo$/mu);
      assert.match(written, /^hadolint=false$/mu);
      assert.match(
        written,
        /^shell-globs<<RUN_CHECKS_EOF\ndot_bashrc\ndot_zshrc\nRUN_CHECKS_EOF$/mu,
      );

      const escaped = formatGithubOutput({ "shell-globs": "RUN_CHECKS_EOF\nsecond" });
      assert.match(escaped, /^shell-globs<<RUN_CHECKS_EOF_1\n/u);
    },
  );
});

test("a toggle takes its shared default, an input switches it on, and options-json decides", () => {
  withTempRepo({}, (dir) => {
    const defaults = resolveRunChecksOptions({ rootDir: dir, optionsJson: "{}" });
    assert.equal(defaults["managed-files-guard"], "false");
    assert.equal(defaults.zizmor, "true");
    assert.equal(defaults["managed-files-guard-standards-ref"], "main");
    assert.equal(defaults["zizmor-fail-on-severity"], "low");

    const onByInput = resolveRunChecksOptions({
      rootDir: dir,
      optionsJson: "{}",
      runManagedFilesGuard: true,
    });
    assert.equal(onByInput["managed-files-guard"], "true");
    assert.equal(onByInput["needs-standards"], "true");

    const overridden = resolveRunChecksOptions({
      rootDir: dir,
      optionsJson: JSON.stringify({ "managed-files-guard": false, zizmor: false }),
      runManagedFilesGuard: true,
    });
    assert.equal(overridden["managed-files-guard"], "false");
    assert.equal(overridden.zizmor, "false");
  });
});

test("a changed default in the standards checkout changes the resolved options, and a missing file stops the run", () => {
  const DEFAULTS_FILE = "components/check-defaults/check-defaults.json";
  const defaultsWith = (typos: boolean): string =>
    JSON.stringify({
      ...CHECK_DEFAULTS_FIXTURE,
      runChecks: { ...CHECK_DEFAULTS_FIXTURE.runChecks, typos },
    });
  const resolveWith = (standards: Readonly<Record<string, string>>) => {
    let result = { status: -1 as number | null, stderr: "", written: "" };
    withTempRepo({ "output.txt": "" }, (dir) => {
      withTempRepo(standards, (standardsRoot) => {
        const outputFile = path.join(dir, "output.txt");
        const { status, stderr } = spawnSync(process.execPath, [RESOLVE_PATH], {
          env: {
            PATH: process.env.PATH,
            GITHUB_WORKSPACE: dir,
            GITHUB_OUTPUT: outputFile,
            STANDARDS_DIR: standardsRoot,
          },
          encoding: "utf8",
        });
        result = { status, stderr, written: fs.readFileSync(outputFile, "utf8") };
      });
    });
    return result;
  };
  for (const typos of [true, false]) {
    const { status, stderr, written } = resolveWith({ [DEFAULTS_FILE]: defaultsWith(typos) });
    assert.equal(status, 0, stderr);
    assert.match(written, new RegExp(`^typos=${String(typos)}$`, "mu"));
  }
  const missing = resolveWith({ "README.md": "" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^::error::resolve-run-checks-options: cannot read .*Not a fix: /mu);
  assert.equal(missing.written, "");
});
