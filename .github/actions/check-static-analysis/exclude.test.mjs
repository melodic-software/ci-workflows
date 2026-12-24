import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { initFixtureRepo, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const RUN_PATH = fileURLToPath(new URL("run.mjs", import.meta.url));

const FAKE_YAMLLINT = `#!/usr/bin/env bash
status=0
while [[ "$1" != -- ]]; do shift; done
shift
for target in "$@"; do
  echo "$target" >>"$0.targets"
  if [[ "$target" == *.y*ml ]]; then
    echo "$target:1:1: [error] syntax error (syntax)"
    status=1
  fi
done
exit "$status"
`;

const FAKE_BIOME = `#!/usr/bin/env bash
diagnostic='{"category":"lint/x","severity":"error","description":"x","location":{"path":{"file":"%s"},"span":null}}'
printf '{"diagnostics":['
printf "$diagnostic" src/kept.js
printf ','
printf "$diagnostic" vendored/left-out.js
printf ','
printf "$diagnostic" data.json
printf ']}'
exit 1
`;

function fixture(t, files, tools) {
  const { dir, gitEnv } = initFixtureRepo(files);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-exclude-bin-"));
  for (const [name, script] of Object.entries(tools)) {
    writePinnedTool(bin, name, script);
  }
  writeFiles(bin, { ".yamllint.yaml": "" });
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const receivedYamlFiles = () =>
    fs
      .readFileSync(path.join(bin, "yamllint.targets"), "utf8")
      .split("\n")
      .filter((target) => /\.ya?ml$/u.test(target));
  return {
    dir,
    standardsDir: bin,
    env: { ...gitEnv, PATH: `${bin}:${gitEnv.PATH ?? ""}` },
    receivedYamlFiles,
  };
}

const blockedFiles = (result) => result.blockingFindings.map(({ file }) => file).sort();

const TEMPLATES = {
  "template.yaml": "{{ x }}\n",
  "sub/template.yaml": "{{ x }}\n",
  "modify_a.yml": "{{ x }}\n",
  ".config/deep/modify_b.yml": "{{ x }}\n",
  "kept.yml": "a: 1\n",
};

test("a glob leaves out its files from the repository root, at any depth with **/, and with Windows separators", (t) => {
  const { dir, env, standardsDir } = fixture(t, TEMPLATES, {
    yamllint: FAKE_YAMLLINT,
  });
  for (const [glob, judged] of [
    [
      "template.yaml",
      [".config/deep/modify_b.yml", "kept.yml", "modify_a.yml", "sub/template.yaml"],
    ],
    ["**/modify_*.yml", ["kept.yml", "sub/template.yaml", "template.yaml"]],
    [".config\\deep\\*.yml", ["kept.yml", "modify_a.yml", "sub/template.yaml", "template.yaml"]],
  ]) {
    const result = runStaticAnalysisCheck({
      tool: "yamllint",
      rootDir: dir,
      standardsDir,
      mode: "enforcing",
      env: {
        ...env,
        STATIC_ANALYSIS_EXCLUDE_YAMLLINT: JSON.stringify([{ glob, reason: "a template" }]),
      },
    });
    assert.deepEqual(blockedFiles(result), judged, glob);
  }
});

test("a changed file that is excluded is judged on neither side, and its sibling still is", (t) => {
  const { dir, env, standardsDir } = fixture(t, TEMPLATES, {
    yamllint: FAKE_YAMLLINT,
  });
  writeFiles(dir, { "template.yaml": "{{ y }}\n", "new.yml": "a: 1\n" });
  spawnSync("git", ["add", "."], { cwd: dir, env });
  const result = runStaticAnalysisCheck({
    tool: "yamllint",
    rootDir: dir,
    standardsDir,
    mode: "auto",
    baseRef: "HEAD",
    env: {
      ...env,
      STATIC_ANALYSIS_EXCLUDE_YAMLLINT: JSON.stringify([
        { glob: "template.yaml", reason: "a template" },
      ]),
    },
  });
  assert.deepEqual(blockedFiles(result), ["new.yml"]);
  assert.deepEqual(result.advisoryFindings, []);
});

test("the tool never receives an excluded file, in a full scan or a comparison with the base", (t) => {
  for (const mode of [{ mode: "enforcing" }, { mode: "auto", baseRef: "HEAD" }]) {
    const { dir, env, standardsDir, receivedYamlFiles } = fixture(t, TEMPLATES, {
      yamllint: FAKE_YAMLLINT,
    });
    writeFiles(dir, { "template.yaml": "{{ y }}\n", "kept.yml": "a: 2\n" });
    runStaticAnalysisCheck({
      tool: "yamllint",
      rootDir: dir,
      standardsDir,
      ...mode,
      env: {
        ...env,
        STATIC_ANALYSIS_EXCLUDE_YAMLLINT: JSON.stringify([
          { glob: "template.yaml", reason: "a template" },
        ]),
      },
    });
    const received = receivedYamlFiles();
    assert.ok(received.includes("kept.yml"), mode.mode);
    assert.ok(!received.includes("template.yaml"), mode.mode);
  }
});

test("a tool that scans the whole folder leaves out and counts every excluded file, whatever its type", (t) => {
  const { dir, env } = fixture(
    t,
    {
      "biome.json": "{}\n",
      "data.json": "{}\n",
      "src/kept.js": "export {};\n",
      "vendored/left-out.js": "export {};\n",
    },
    { biome: FAKE_BIOME },
  );
  const scan = (...globs) => {
    const result = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "enforcing",
      env: {
        ...env,
        STATIC_ANALYSIS_EXCLUDE_BIOME: JSON.stringify(
          globs.map((glob) => ({ glob, reason: "vendored" })),
        ),
      },
    });
    return {
      judged: blockedFiles(result),
      counts: result.exclusions.map(({ fileCount }) => fileCount),
    };
  };
  assert.deepEqual(scan(), {
    judged: ["data.json", "src/kept.js", "vendored/left-out.js"],
    counts: [],
  });
  assert.deepEqual(scan("vendored/**", "data.json"), {
    judged: ["src/kept.js"],
    counts: [1, 1],
  });
  assert.deepEqual(scan("**/*.js"), { judged: ["data.json"], counts: [2] });
});

test("an exclusion of one rule keeps the other rules and the other files", (t) => {
  const { dir, env } = fixture(
    t,
    {
      "biome.json": "{}\n",
      "data.json": "{}\n",
      "src/kept.js": "export {};\n",
      "vendored/left-out.js": "export {};\n",
    },
    { biome: FAKE_BIOME },
  );
  for (const [glob, rule, judged, fileCount] of [
    ["**", "lint/x", [], 3],
    ["src/**", "lint/x", ["data.json", "vendored/left-out.js"], 1],
    ["**", "lint/y", ["data.json", "src/kept.js", "vendored/left-out.js"], 0],
  ]) {
    const result = runStaticAnalysisCheck({
      tool: "biome",
      rootDir: dir,
      mode: "enforcing",
      env: {
        ...env,
        STATIC_ANALYSIS_EXCLUDE_BIOME: JSON.stringify([
          {
            glob,
            rule,
            reason: "outside-limit: generated: https://example.invalid/why",
          },
        ]),
      },
    });
    assert.deepEqual(blockedFiles(result), judged, `${rule} in ${glob}`);
    assert.equal(result.exclusions[0].fileCount, fileCount);
  }
});

test("a change that moves a rule from automation.json to the tool's config keeps the entry of the base", (t) => {
  const excluding = (...rules) =>
    rules.map((rule) => ({
      glob: "**",
      rule,
      reason: "outside-limit: example: https://example.invalid/why",
    }));
  const automation = (...rules) =>
    JSON.stringify({
      checks: {
        staticAnalysis: { tools: { ruff: { exclude: excluding(...rules) } } },
      },
    });
  const { dir, gitEnv } = initFixtureRepo({
    "automation.json": automation("F401", "F841"),
    "ruff.toml": '[lint]\nselect = ["F"]\n',
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, {
    "automation.json": automation("F401"),
    "ruff.toml": '[lint]\nselect = ["F"]\nignore = ["F841"]\n',
    "a.py": "import os\n\n\ndef f():\n    x = 1\n",
  });
  spawnSync("git", ["add", "."], { cwd: dir, env: gitEnv });
  const result = runStaticAnalysisCheck({
    tool: "ruff",
    rootDir: dir,
    mode: "enforcing",
    baseRef: "HEAD",
    env: {
      ...gitEnv,
      STATIC_ANALYSIS_EXCLUDE_RUFF: JSON.stringify(excluding("F401")),
    },
  });
  assert.deepEqual(result.blockingFindings, []);
});

const runWithExclusions = ({ dir, env, standardsDir }, exclude) =>
  spawnSync("node", [RUN_PATH], {
    encoding: "utf8",
    env: {
      ...env,
      ROOT_DIR: dir,
      STANDARDS_DIR: standardsDir,
      GITHUB_OUTPUT: "",
      GITHUB_STEP_SUMMARY: "",
      OPTIONS_JSON: JSON.stringify({
        tools: "yamllint",
        "yamllint-mode": "enforcing",
        "yamllint-exclude": exclude,
      }),
    },
  });

test("the log names each glob, its reason and how many of the tool's files it left out", (t) => {
  const repository = fixture(
    t,
    { ...TEMPLATES, "sub/notes.md": "x\n" },
    { yamllint: FAKE_YAMLLINT },
  );
  const { stdout, stderr } = runWithExclusions(repository, [
    { glob: "sub/**", reason: "templates\n::error::not a command" },
    { glob: "gone.yml", reason: "a template" },
    {
      glob: "kept.yml",
      rule: "comments",
      reason: "outside-limit: generated: https://example.invalid/why",
    },
  ]);
  assert.match(
    stdout,
    /^yamllint: left out 1 file\(s\) that match "sub\/\*\*", because "templates\\n::error::not a command"$/mu,
  );
  assert.match(stdout, /^yamllint: left out 0 file\(s\) that match "gone\.yml"/mu);
  assert.match(
    stdout,
    /^yamllint: left out "comments" in 0 file\(s\) that match "kept\.yml", because "outside-limit: generated: https:\/\/example\.invalid\/why"$/mu,
  );
  assert.doesNotMatch(stderr, /sub\/template\.yaml/u);
  assert.match(stderr, /kept\.yml/u);
});

test("an exclusion without a reason fails the tool", (t) => {
  const repository = fixture(t, TEMPLATES, { yamllint: FAKE_YAMLLINT });
  for (const exclude of [[{ glob: "template.yaml" }], [{ glob: "template.yaml", reason: " " }]]) {
    const { status, stderr } = runWithExclusions(repository, exclude);
    assert.equal(status, 1);
    assert.match(stderr, /yamllint-exclude\[0\]: .*Fix: .*Not a fix: /u);
  }
});
