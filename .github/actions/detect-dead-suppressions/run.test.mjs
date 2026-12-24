import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { makeTemporaryDirectory } from "../../scripts/temporary-directories.cjs";
import { initFixtureRepo, writeFiles } from "../check-static-analysis/git-fixture.mjs";
import { main } from "./detect.mjs";

const RUN = fileURLToPath(new URL("run.sh", import.meta.url));
const ZIZMOR = process.env.ZIZMOR || fileURLToPath(new URL("fake-zizmor.mjs", import.meta.url));
const SHARED_CONFIG = `rules:
  dangerous-triggers:
    ignore:
      - shared.yml
  unpinned-uses:
    config:
      policies:
        "*": hash-pin
`;
const RCFILE = "shell=bash\ndisable=SC2016\n";

const script = (...lines) => ["#!/usr/bin/env bash", ...lines, ""].join("\n");
const disable = (codes) => `# shellcheck disable=${codes}`;
const ignore = (rules) => `# zizmor: ignore[${rules}] a reason`;

const workflow = ({ trigger = "", steps = [] }) =>
  [
    "name: Fixture",
    "on:",
    `  pull_request_target:${trigger}`,
    "permissions: {}",
    "jobs:",
    "  job:",
    "    name: Job",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: 'true'",
    ...steps,
    "",
  ].join("\n");

function detect(dir, env = {}) {
  const temporary = makeTemporaryDirectory("dead-suppressions-");
  const output = path.join(temporary, "output");
  writeFiles(temporary, { output: "", "zizmor.yml": SHARED_CONFIG });
  const result = spawnSync("bash", [RUN], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_OUTPUT: output,
      JOBS: "2",
      RUNNER_TEMP: temporary,
      ZIZMOR,
      ZIZMOR_BASE_CONFIG: path.join(temporary, "zizmor.yml"),
      ZIZMOR_OFFLINE: "true",
      ZIZMOR_TOKEN: "unused",
      ...env,
    },
  });
  return {
    status: result.status,
    log: result.stdout + result.stderr,
    output: readFileSync(output, "utf8"),
    dead: result.stdout
      .split("\n")
      .filter((line) => line.endsWith(" hides no finding"))
      .map((line) => line.replace(" hides no finding", "")),
    leftovers: readdirSync(temporary).filter((name) => name.startsWith("dead-suppressions.")),
  };
}

function repository(t, files) {
  const { dir } = initFixtureRepo({ ".shellcheckrc": RCFILE, ...files });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a directive that hides a finding is live, and one on clean code or for a rule that is off is dead", (t) => {
  const dir = repository(t, {
    "live.sh": script(disable("SC2086"), "echo $1", 'echo "$1"'),
    "dead.sh": script("true", disable("SC2086"), 'echo "$1"'),
    "off.sh": script("true", disable("SC2016"), "echo '$HOME'"),
    extensionless: script("true", `${disable("SC2154")} # é`, 'echo "$1"'),
  });
  const { status, dead, output, leftovers } = detect(dir);
  assert.equal(status, 0);
  assert.deepEqual(dead, [
    "`dead.sh:3`: ShellCheck `SC2086`",
    "`extensionless:3`: ShellCheck `SC2154`",
    "`off.sh:3`: ShellCheck `SC2016`",
  ]);
  assert.match(output, /^found=true\n/u);
  assert.match(output, /^- `dead\.sh:3`: ShellCheck `SC2086`$/mu);
  assert.deepEqual(leftovers, []);
});

test("each rule of a directive is judged alone, also in ranges, `all` and a second key", (t) => {
  const dir = repository(t, {
    "a.sh": script(
      "true",
      disable("SC2086,SC2154"),
      "echo $1",
      disable("SC2000-SC2100"),
      "echo $1",
      disable("all"),
      'echo "$1"',
      `${disable("SC2086")} disable=SC2034 # é`,
      "echo $1",
      disable("2154,SC2086"),
      "echo $1",
      disable("SC2154-SC2155,SC2086"),
      "echo $1",
    ),
  });
  assert.deepEqual(detect(dir).dead, [
    "`a.sh:3`: ShellCheck `SC2154`",
    "`a.sh:7`: ShellCheck `all`",
    "`a.sh:9`: ShellCheck `SC2034`",
    "`a.sh:11`: ShellCheck `2154`",
    "`a.sh:13`: ShellCheck `SC2154-SC2155`",
  ]);
});

test("several directives for one rule are told apart, and of two that hide one finding only one is dead", (t) => {
  const dir = repository(t, {
    "many.sh": script(
      "true",
      disable("SC2086"),
      "echo $1",
      disable("SC2086"),
      'echo "$1"',
      disable("SC2086"),
      "echo $2",
    ),
    "nested.sh": script(disable("SC2086"), "echo $1", disable("SC2086"), "echo $2"),
  });
  assert.deepEqual(detect(dir).dead, [
    "`many.sh:5`: ShellCheck `SC2086`",
    "`nested.sh:4`: ShellCheck `SC2086`",
  ]);
});

test("text that only looks like a directive is left alone, and a script ShellCheck cannot parse is named", (t) => {
  const dir = repository(t, {
    "text.sh": script("cat <<'TEXT'", disable("SC2086"), "TEXT"),
    "broken.sh": script(disable("SC2086"), "if true; then"),
  });
  const { status, dead, log } = detect(dir);
  assert.equal(status, 0);
  assert.deepEqual(dead, []);
  assert.match(log, /^broken\.sh: not judged/mu);
});

test("files from the repository's shell globs are judged too", (t) => {
  const dir = repository(t, {
    "dot_bashrc.d": script("true", disable("SC2086"), 'echo "$1"'),
  });
  assert.deepEqual(detect(dir).dead, []);
  assert.deepEqual(detect(dir, { SHELL_GLOBS: "dot_bash*" }).dead, [
    "`dot_bashrc.d:3`: ShellCheck `SC2086`",
  ]);
});

test("a rule that is already excluded for the shell globs is dead there, and live in a standard script", (t) => {
  const live = script("true", disable("SC2086"), "echo $1");
  const dir = repository(t, { "dot_bashrc.d": live, "dot_bash.sh": live });
  const env = { SHELL_GLOBS: "dot_bash*" };
  assert.deepEqual(detect(dir, env).dead, []);
  assert.deepEqual(detect(dir, { ...env, EXTRA_EXCLUDE_CODES: "SC1090,SC2086" }).dead, [
    "`dot_bashrc.d:3`: ShellCheck `SC2086`",
  ]);
});

test("zizmor comments and config entries that hide nothing are dead, also when the shared config covers them", (t) => {
  const dir = repository(t, {
    ".github/zizmor.yaml": [
      "rules:",
      "  dangerous-triggers:",
      "    ignore:",
      "      - covered.yml",
      "      - shared.yml",
      "      - pinned.yml:9",
      "      - gone.yml",
      "",
    ].join("\n"),
    ".github/workflows/covered.yml": workflow({}),
    ".github/workflows/shared.yml": workflow({}),
    ".github/workflows/pinned.yml": workflow({
      trigger: ` ${ignore("dangerous-triggers")}`,
      steps: [
        `      - uses: a/b@v1 ${ignore("unpinned-uses,ref-confusion")}`,
        `      - uses: a/b@${"0".repeat(40)} ${ignore("unpinned-uses")}`,
      ],
    }),
  });
  const { status, log, dead } = detect(dir, {
    ZIZMOR_CALLER_CONFIG: ".github/zizmor.yaml",
  });
  assert.equal(status, 0, log);
  assert.deepEqual(dead, [
    "`.github/workflows/pinned.yml:11`: zizmor `ref-confusion`",
    "`.github/workflows/pinned.yml:12`: zizmor `unpinned-uses`",
    "`.github/zizmor.yaml:5`: zizmor `dangerous-triggers` for `shared.yml`",
    "`.github/zizmor.yaml:6`: zizmor `dangerous-triggers` for `pinned.yml:9`",
    "`.github/zizmor.yaml:7`: zizmor `dangerous-triggers` for `gone.yml`",
  ]);
});

test("a dead config entry is reported on its own line when a similar entry stands earlier", (t) => {
  const dir = repository(t, {
    ".github/zizmor.yaml": [
      "rules:",
      "  dangerous-triggers: # not ci.yml",
      "    ignore:",
      "      - release-ci.yml",
      "      - ci.yml",
      "      - gone.yml:12",
      "      - gone.yml:1",
      "  github-app:",
      "    ignore:",
      "      - gone.yml:12",
      "      - gone.yml#token",
      "",
    ].join("\n"),
    ".github/workflows/release-ci.yml": workflow({}),
  });
  const { log, dead } = detect(dir, {
    ZIZMOR_CALLER_CONFIG: ".github/zizmor.yaml",
  });
  assert.deepEqual(
    dead,
    [
      "`.github/zizmor.yaml:5`: zizmor `dangerous-triggers` for `ci.yml`",
      "`.github/zizmor.yaml:6`: zizmor `dangerous-triggers` for `gone.yml:12`",
      "`.github/zizmor.yaml:7`: zizmor `dangerous-triggers` for `gone.yml:1`",
      "`.github/zizmor.yaml:10`: zizmor `github-app` for `gone.yml:12`",
      "`.github/zizmor.yaml:11`: zizmor `github-app` for `gone.yml#token`",
    ],
    log,
  );
});

test("text in a script that only looks like a zizmor ignore is left alone", (t) => {
  const text = ignore("artipacked");
  const dir = repository(t, {
    ".github/workflows/text.yml": workflow({
      trigger: ` ${ignore("dangerous-triggers")}`,
      steps: [
        "      - run: |",
        "          cat <<'TEXT'",
        `          ${text}`,
        "          TEXT",
        `        ${text}`,
        `      - run: "echo '${text}'"`,
        `        name: Step ${text}`,
      ],
    }),
  });
  assert.deepEqual(detect(dir).dead, [
    "`.github/workflows/text.yml:15`: zizmor `artipacked`",
    "`.github/workflows/text.yml:17`: zizmor `artipacked`",
  ]);
});

test("a workflow zizmor cannot load is named, and its ignores are not judged", (t) => {
  const trigger = ` ${ignore("dangerous-triggers")}`;
  const dir = repository(t, {
    ".github/zizmor.yaml":
      "rules:\n  dangerous-triggers:\n    ignore:\n      - broken.yml\n      - gone.yml\n",
    ".github/workflows/broken.yml": workflow({
      trigger,
      steps: ["      - name: [a"],
    }),
    ".github/workflows/live.yml": workflow({ trigger }),
  });
  const { status, log, dead } = detect(dir, {
    ZIZMOR_CALLER_CONFIG: ".github/zizmor.yaml",
  });
  assert.equal(status, 0, log);
  assert.deepEqual(dead, ["`.github/zizmor.yaml:5`: zizmor `dangerous-triggers` for `gone.yml`"]);
  assert.match(log, /^\.github\/workflows\/broken\.yml: not judged/mu);
});

test("a complete zizmor config is used as it is, and its own ignores are not judged", (t) => {
  const dir = repository(t, {
    ".github/zizmor.yaml": SHARED_CONFIG,
    ".github/zizmor-local.yaml": "rules:\n  dangerous-triggers:\n    ignore:\n      - gone.yml\n",
    ".github/workflows/live.yml": workflow({
      trigger: ` ${ignore("dangerous-triggers")}`,
    }),
  });
  const caller = { ZIZMOR_CALLER_CONFIG: ".github/zizmor.yaml" };
  assert.deepEqual(detect(dir, caller).dead, []);
  assert.deepEqual(
    detect(dir, {
      ...caller,
      ZIZMOR_LOCAL_OVERLAY: ".github/zizmor-local.yaml",
    }).dead,
    ["`.github/zizmor-local.yaml:4`: zizmor `dangerous-triggers` for `gone.yml`"],
  );
});

test("the stated fix clears the report and adds no finding", (t) => {
  const dir = repository(t, {
    "a.sh": script(
      "true",
      disable("SC2086,SC2154"),
      "echo $1",
      `${disable("SC2086")} # a reason`,
      'echo "$1"',
    ),
  });
  assert.equal(detect(dir).dead.length, 2);
  writeFiles(dir, {
    "a.sh": script("true", disable("SC2086"), "echo $1", 'echo "$1"'),
  });
  execFileSync("git", ["add", "."], { cwd: dir });
  const { dead, output } = detect(dir);
  assert.deepEqual(dead, []);
  assert.match(output, /^found=false\n/u);
  execFileSync("bash", ["-c", "shellcheck --rcfile=.shellcheckrc a.sh"], {
    cwd: dir,
  });
});

const exclude = (...entries) => ({ EXCLUDE: JSON.stringify(entries) });
const SEED_REASON = "copied into another repository, where it hides a finding";

test("an excluded path is left out with its reason, and the rest is still reported", (t) => {
  const dead = script("true", disable("SC2086,SC2154"), 'echo "$1"');
  const dir = repository(t, { "seeds/a/one.sh": dead, "other.sh": dead });
  const seeds = { glob: "seeds/**", reason: SEED_REASON };
  const both = detect(dir, exclude(seeds));
  assert.deepEqual(both.dead, [
    "`other.sh:3`: ShellCheck `SC2086`",
    "`other.sh:3`: ShellCheck `SC2154`",
  ]);
  assert.match(
    both.log,
    new RegExp(`entry \`seeds/\\*\\*\`: left out 2, because ${SEED_REASON}$`, "mu"),
  );
  const evidence = "outside-limit: only the copy needs it: https://www.shellcheck.net/wiki/SC2086";
  const oneRule = detect(dir, exclude({ ...seeds, rule: "SC2086", reason: evidence }));
  assert.ok(oneRule.dead.includes("`seeds/a/one.sh:3`: ShellCheck `SC2154`"), oneRule.log);
  assert.ok(!oneRule.dead.includes("`seeds/a/one.sh:3`: ShellCheck `SC2086`"), oneRule.log);
  const all = detect(dir, exclude(seeds, { glob: "other.sh", reason: SEED_REASON }));
  assert.match(all.output, /^found=false\n/u);
});

test("an exclusion that leaves out nothing is reported", (t) => {
  const dir = repository(t, { "clean.sh": script("true") });
  const { status, output } = detect(
    dir,
    exclude({ glob: "gone/**", reason: SEED_REASON }, { glob: "clean.sh", reason: SEED_REASON }),
  );
  assert.equal(status, 0);
  assert.match(output, /^found=true\n/u);
  assert.match(output, /^- `dead-suppressions-exclude` entry `gone\/\*\*`$/mu);
  assert.match(output, /^- `dead-suppressions-exclude` entry `clean\.sh`$/mu);
  assert.match(output, /^Remove each listed entry\. .*\n\nNot a fix: /mu);
  assert.doesNotMatch(output, /These suppressions hide no finding/u);
});

test("an exclusion is not called unused when a file that it covers was not judged", (t) => {
  const trigger = ` ${ignore("dangerous-triggers")}`;
  const dir = repository(t, {
    "seeds/broken.sh": script(disable("SC2086"), "if true; then"),
    ".github/zizmor.yaml": "rules:\n  dangerous-triggers:\n    ignore:\n      - broken.yml\n",
    ".github/workflows/broken.yml": workflow({ trigger, steps: ["      - name: [a"] }),
    ".github/workflows/live.yml": workflow({ trigger }),
  });
  const globs = ["seeds/**", ".github/zizmor.yaml", ".github/workflows/broken.yml"];
  const { status, log, output } = detect(dir, {
    ...exclude(...globs.map((glob) => ({ glob, reason: SEED_REASON }))),
    ZIZMOR_CALLER_CONFIG: ".github/zizmor.yaml",
  });
  assert.equal(status, 0, log);
  assert.match(output, /^found=false\n/u, log);
});

test("an exclusion without a reason, or that is not JSON, fails the step", (t) => {
  const dir = repository(t, { "clean.sh": script("true") });
  for (const [EXCLUDE, message] of [
    ['[{"glob":"a.sh"}]', /dead-suppressions-exclude\[0\]: .*Fix: .*Not a fix: /u],
    [
      "a.sh",
      /calls maintenance-file-recurring-issues\.yml, dead-suppressions-exclude: .*JSON.*Fix: .*Not a fix: /u,
    ],
  ]) {
    const { status, log, output } = detect(dir, { EXCLUDE });
    assert.notEqual(status, 0);
    assert.match(log, message);
    assert.equal(output, "");
  }
});

test("a file that the prepare script adds is read, and only tracked files are judged", (t) => {
  const dir = repository(t, {
    ".shellcheckrc": "external-sources=true\nsource-path=SCRIPTDIR\n",
    "use.sh": script("source ./built.sh", disable("SC2154"), 'echo "$built"'),
    "live.sh": script("source ./built.sh", disable("SC2178"), "words=one", 'echo "$words"'),
    "prepare.sh": script(
      "[[ ! -v ZIZMOR_TOKEN ]] || exit 1",
      `printf '%s\\n' 'built=1' 'words=(a b)' '${disable("SC2086")}' 'true' >"$1/built.sh"`,
    ),
  });
  assert.deepEqual(detect(dir).dead, ["`live.sh:3`: ShellCheck `SC2178`"]);
  const { status, dead, log } = detect(dir, { PREPARE_SCRIPT: "prepare.sh" });
  assert.equal(status, 0, log);
  assert.deepEqual(dead, ["`use.sh:3`: ShellCheck `SC2154`"]);
});

test("a tracked file that the prepare script overwrites is judged as committed", (t) => {
  const dir = repository(t, {
    "copy.sh": script("# GENERATED", disable("SC2086"), "true"),
    "prepare.sh": script(
      `printf '%s\\n' '#!/usr/bin/env bash' '${disable("SC2086")}' 'true' >"$1/copy.sh"`,
    ),
  });
  const { status, dead, log } = detect(dir, { PREPARE_SCRIPT: "prepare.sh" });
  assert.equal(status, 0, log);
  assert.deepEqual(dead, ["`copy.sh:3`: ShellCheck `SC2086`"]);
});

test("a prepare script that fails or is missing stops the step", (t) => {
  const dir = repository(t, { "prepare.sh": script("exit 3") });
  for (const PREPARE_SCRIPT of ["prepare.sh", "gone.sh"]) {
    const { status, log, output } = detect(dir, { PREPARE_SCRIPT });
    assert.notEqual(status, 0);
    assert.match(log, /'(?:prepare|gone)\.sh' failed; .* Fix the script, .* is not a fix: /u);
    assert.equal(output, "");
  }
});

test("a tool that cannot run fails the step and reports nothing", (t) => {
  const dir = repository(t, {
    ".github/workflows/a.yml": workflow({
      trigger: ` ${ignore("dangerous-triggers")}`,
    }),
  });
  const { status, output, log } = detect(dir, { ZIZMOR: "false" });
  assert.notEqual(status, 0);
  assert.equal(output, "");
  assert.match(log, /zizmor failed/u);
});

test("a missing setting is named", async () => {
  await assert.rejects(main({}), /^Error: WORK is required$/u);
});
