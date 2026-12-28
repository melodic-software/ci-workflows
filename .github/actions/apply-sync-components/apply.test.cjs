"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { NO_GIT_CONFIG, commitFiles, git } = require("../../scripts/git-fixtures.cjs");
const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const UPDATE = "update-shared-files";
const SOURCE = ".standards-src";
const TARGET = ".target";
const REPOSITORY = "melodic-software/example";
const FILES = { "shared-files.json": "old", "shared-files.mjs": "original" };
const FAILED = 7;
const ENGINE = `set -euo pipefail
shopt -s inherit_errexit
case "$1" in
  --help) echo "apply $COMMANDS" ;;
  apply) touch applied ;;
  ${UPDATE})
    [[ -f applied && "$COMMANDS" == "$1" ]]
    echo "$*"
    for file in ${Object.keys(FILES).join(" ")}; do
      echo changed >"${TARGET}/$file"
    done
    exit "$UPDATE_STATUS" ;;
  dest-paths | retired-paths) ;;
  *) exit 2 ;;
esac
`;

function apply(commands, status = 0) {
  const cwd = makeTemporaryDirectory("sync-components-");
  const distribution = path.join(cwd, SOURCE, "distribution");
  fs.mkdirSync(distribution, { recursive: true });
  fs.writeFileSync(path.join(distribution, "sync-manifest.sh"), ENGINE);
  fs.writeFileSync(path.join(cwd, "date"), "#!/bin/sh\necho 2\n", { mode: 0o755 });
  const target = path.join(cwd, TARGET);
  git(cwd, "init", "--quiet", target);
  commitFiles(target, FILES);
  const output = path.join(cwd, "output");
  const result = spawnSync("bash", [path.join(__dirname, "apply.sh")], {
    cwd,
    encoding: "utf8",
    env: {
      ...NO_GIT_CONFIG,
      PATH: `${cwd}:${process.env.PATH}`,
      MANIFEST: "custom.yml",
      TARGET: REPOSITORY,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: cwd,
      COMMANDS: commands,
      UPDATE_STATUS: String(status),
    },
  });
  return { ...result, output };
}

test("a supported update runs after apply and counts toward the lock decision", () => {
  const result = apply(UPDATE);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout.trim(),
    `${UPDATE} --source-root ${SOURCE} --target ${REPOSITORY} --target-root ${TARGET}`,
  );
  assert.match(fs.readFileSync(result.output, "utf8"), /^advance-own=true$/mu);
});

test("an engine without the update command still applies the components", () => {
  const result = apply(`${UPDATE}-preview`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(fs.readFileSync(result.output, "utf8"), /^advance-own=false$/mu);
});

test("a failed update stops the sync", () => {
  const result = apply(UPDATE, FAILED);
  assert.equal(result.status, FAILED, result.stderr);
});
