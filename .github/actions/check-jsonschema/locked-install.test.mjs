import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import temporaryDirectories from "../../scripts/temporary-directories.cjs";

const TOOL = "check-jsonschema";
const LOCK = fs.readFileSync(path.join(import.meta.dirname, "requirements.txt"), "utf8");
const TOOL_ENTRY = new RegExp(`^${TOOL}==(?:.*\\\\\\n)+.*`, "mu").exec(LOCK)[0];
const TOOL_HASHES = [...TOOL_ENTRY.matchAll(/sha256:([\da-f]{64})/gu)].map(([, hash]) => hash);

function runWithLock(lock) {
  const root = temporaryDirectories.makeTemporaryDirectory("check-jsonschema-lock-");
  for (const script of ["run.sh", "create-venv.sh"]) {
    fs.copyFileSync(path.join(import.meta.dirname, script), path.join(root, script));
  }
  fs.writeFileSync(path.join(root, "requirements.txt"), lock);
  fs.writeFileSync(path.join(root, "schema.json"), '{"type":"object"}');
  fs.writeFileSync(path.join(root, "good.json"), "{}");
  const { status, stdout, stderr } = spawnSync("bash", [path.join(root, "run.sh")], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      BUILTIN: "",
      FILES: "good.json",
      OPTIONS_JSON: "{}",
      RUNNER_TEMP: root,
      SCHEMAFILE: "schema.json",
    },
  });
  return { status, log: stdout + stderr };
}

const changeHash = (hash) => LOCK.replace(hash, `${hash[0] === "0" ? "1" : "0"}${hash.slice(1)}`);

test("the lock file installs, and one changed hash of the tool stops it by name", () => {
  const unchanged = runWithLock(LOCK);
  assert.equal(unchanged.status, 0, unchanged.log);
  assert.match(unchanged.log, /validation done/u);

  const refused = TOOL_HASHES.map((hash) => runWithLock(changeHash(hash))).filter(
    ({ status }) => status !== 0,
  );
  assert.equal(refused.length, 1, "only the hash of the wheel is used");
  const [{ status, log }] = refused;
  assert.equal(status, 1);
  assert.match(log, new RegExp(`${TOOL}==`, "u"));
  assert.match(log, /hash/iu);
  assert.match(log, new RegExp(`^::error::${TOOL}: `, "mu"));
  assert.doesNotMatch(log, /validation done/u);
});
