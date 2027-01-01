"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { STANDARDS_ROOT } = require("#scripts/standards-checkout-fixture.cjs");
const { makeTemporaryDirectory } = require("#scripts/temporary-directories.cjs");
const { needsAbility } = require("#scripts/test-abilities.cjs");

const PYTHON_LOCK = path.join(
  __dirname,
  "../check-static-analysis/tools/gdtoolkit-requirements.txt",
);
const REACH_REGISTRIES =
  "uv --version && curl -fsSI --fail-early --max-time 10 https://registry.npmjs.org/lefthook https://pypi.org/simple/gdtoolkit/";
const withRegistries = needsAbility(
  "install from npm and PyPI",
  spawnSync("bash", ["-c", REACH_REGISTRIES]).status === 0,
);

const INSTALL = `
MELODIC_SETUP_LIBONLY=1 source "$1/components/cloud-environment/setup.sh"
LOG="$PWD/log" SETUP_LOG="$PWD/log" DEGRADED_EVENTS="$PWD/missing"
HOOK_BIN_DIR="$PWD/bin" HOOK_NPM_DIR="$PWD/npm" HOOK_PYTHON_DIR="$PWD/python"
replaceable_bin_dir() { printf '%s\\n' "$HOOK_BIN_DIR"; }
fetch_standards_file() { cp -- "$PWD/locks/$1" "$2"; }
mkdir bin
install_npm_hook_tools
install_hashed_python_tool gdtoolkit locks/requirements.txt gdlint gdformat
report_hook_tool gdtoolkit "$?"
`;

function install({ npmLock, pythonLock }) {
  const root = makeTemporaryDirectory("locked-install-");
  const inRoot = (...parts) => path.join(root, ...parts);
  const read = (name) => (fs.existsSync(inRoot(name)) ? fs.readFileSync(inRoot(name), "utf8") : "");
  fs.mkdirSync(inRoot("locks"));
  fs.copyFileSync(path.join(STANDARDS_ROOT, "package.json"), inRoot("locks/package.json"));
  fs.writeFileSync(inRoot("locks/package-lock.json"), JSON.stringify(npmLock));
  fs.writeFileSync(inRoot("locks/requirements.txt"), pythonLock);
  const { status, stderr } = spawnSync("bash", ["-c", INSTALL, "_", STANDARDS_ROOT], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(status, 0, stderr);
  const versionOf = (command) =>
    spawnSync(inRoot("bin", command), ["--version"], { encoding: "utf8" }).stdout?.trim();
  return {
    log: read("log"),
    missing: read("missing")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t")[0]),
    versions: ["lefthook", "gdlint", "gdformat"].map(versionOf),
  };
}

test(
  "a changed hash of a real npm or PyPI package stops its installation and names the tool",
  withRegistries,
  () => {
    const npmLock = JSON.parse(
      fs.readFileSync(path.join(STANDARDS_ROOT, "package-lock.json"), "utf8"),
    );
    const pythonLock = fs.readFileSync(PYTHON_LOCK, "utf8");
    const lefthook = npmLock.packages["node_modules/lefthook"];
    const [gdtoolkit, version] = /^gdtoolkit==(\S+)(?: \\\n +--hash=\S+)+/mu.exec(pythonLock);

    const good = install({ npmLock, pythonLock });
    assert.deepEqual(good.missing, [], good.log);
    assert.ok(
      good.versions[0].startsWith(`lefthook version ${lefthook.version} `),
      good.versions[0],
    );
    assert.deepEqual(good.versions.slice(1), [`gdlint ${version}`, `gdformat ${version}`]);

    lefthook.integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
    const changed = gdtoolkit.replaceAll(/sha256:[\da-f]{64}/gu, `sha256:${"0".repeat(64)}`);
    const bad = install({ npmLock, pythonLock: pythonLock.replace(gdtoolkit, changed) });
    assert.deepEqual(bad.versions, [undefined, undefined, undefined]);
    assert.ok(bad.missing.includes("lefthook") && bad.missing.includes("gdtoolkit"), bad.log);
    assert.match(bad.log, /EINTEGRITY/u);
    assert.match(bad.log, /hash mismatch.*gdtoolkit/iu);
  },
);
