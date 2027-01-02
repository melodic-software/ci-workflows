"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

const UPDATE = "update-shared-files";
const SOURCE = ".standards-src";
const TARGET = ".target";
const REPOSITORY = "melodic-software/example";
const FAILED = 7;
const ENGINE = `set -euo pipefail
shopt -s inherit_errexit
case "$1" in
  --help) echo "apply $COMMANDS" ;;
  apply) touch applied ;;
  ${UPDATE})
    [[ -f applied && "$COMMANDS" == "$1" ]]
    echo "$*"
    exit "$UPDATE_STATUS" ;;
  *) exit 2 ;;
esac
`;

function apply(commands, status = 0) {
  const cwd = makeTemporaryDirectory("sync-components-");
  const distribution = path.join(cwd, SOURCE, "distribution");
  fs.mkdirSync(distribution, { recursive: true });
  fs.writeFileSync(path.join(distribution, "sync-manifest.sh"), ENGINE);
  return spawnSync("bash", [path.join(__dirname, "apply.sh")], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      MANIFEST: "custom.yml",
      TARGET: REPOSITORY,
      COMMANDS: commands,
      UPDATE_STATUS: String(status),
    },
  });
}

test("a supported update runs after apply", () => {
  const result = apply(UPDATE);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout.trim(),
    `${UPDATE} --source-root ${SOURCE} --target ${REPOSITORY} --target-root ${TARGET}`,
  );
});

test("an engine without the update command still applies the components", () => {
  const result = apply(`${UPDATE}-preview`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

test("a failed update stops the sync", () => {
  const result = apply(UPDATE, FAILED);
  assert.equal(result.status, FAILED, result.stderr);
});
