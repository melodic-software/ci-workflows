import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import temporaryDirectories from "../../scripts/temporary-directories.cjs";
import { COMPLEXIPY } from "./tools/complexipy.mjs";
import { createPackageFolders } from "./tools/pinned-packages.mjs";
import { isOnPath } from "./tools/pinned-tool.mjs";
import { RUFF } from "./tools/ruff.mjs";
import { TY } from "./tools/ty.mjs";

const skip = !isOnPath("uv", process.env);

function installFrom(text) {
  const root = temporaryDirectories.makeTemporaryDirectory("tool-requirements-");
  return createPackageFolders(root, process.env)({ file: "requirements.txt", text });
}

for (const [{ binary, version }, folder] of [
  [RUFF, "../ruff"],
  [TY, "tools"],
  [COMPLEXIPY, "tools"],
]) {
  const file = path.join(import.meta.dirname, folder, `${binary}-requirements.txt`);

  test(`${binary} installs from its hashes and has the pinned version`, { skip }, () => {
    const installed = installFrom(fs.readFileSync(file, "utf8"));
    const [python] = fs.readdirSync(path.join(installed, "lib"));
    const { stdout } = spawnSync(path.join(installed, "bin", binary), ["--version"], {
      encoding: "utf8",
      env: { ...process.env, PYTHONPATH: path.join(installed, "lib", python, "site-packages") },
    });
    assert.equal(stdout.trim().split(" ")[1], version);
  });

  test(`${binary} with other hashes is refused`, { skip }, () => {
    const changed = fs
      .readFileSync(file, "utf8")
      .replaceAll(/sha256:\w+/gu, `sha256:${"0".repeat(64)}`);
    assert.throws(() => installFrom(changed), /hash mismatch/iu);
  });
}
