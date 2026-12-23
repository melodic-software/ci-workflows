"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  lockChanges,
  renderLock,
  simulatedApi,
  COMMITTED,
  GITHUB_ENV,
} = require("./repin-actions-lock-fixtures.cjs");

function compareLocks(
  t,
  after,
  before = renderLock(COMMITTED),
  options = [],
  api = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-changes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["before", "after"].map((name) => path.join(dir, name));
  fs.writeFileSync(files[0], before);
  fs.writeFileSync(files[1], after);
  const apiLog = path.join(dir, "api.log");
  const result = spawnSync(
    process.execPath,
    [lockChanges, ...options, ...files, "melodic-software/ci-workflows"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ...GITHUB_ENV,
        ...simulatedApi(dir, apiLog, api),
      },
    },
  );
  return {
    ...result,
    api: fs.readFileSync(apiLog, "utf8").split("\n").filter(Boolean),
  };
}

module.exports = { compareLocks };
