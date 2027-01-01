import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import temporaryDirectories from "./temporary-directories.cjs";
import workflowYaml from "./workflow-yaml.cjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const read = (file) => fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
const lockOf = ({ file, source }) =>
  path.posix.join(path.posix.dirname(file), `${source.package}-requirements.txt`);
const SCRIPT = ".github/scripts/renew-python-locks.sh";
const POLICY = workflowYaml.parseWorkflow(read(".github/version-bump/policy.yaml"));

const TOOLS_WITHOUT_LOCK = {
  gdtoolkit:
    "With a lock, the installer in standards links only gdlint, but a shared hook needs gdformat too.",
};
const PYTHON_TOOLS = Object.values(POLICY.tools).filter(
  ({ file, source }) =>
    source?.type === "pypi" && /actions\/(?:ruff|check-static-analysis\/tools)\//u.test(file),
);

function pinnedVersion({ file, version }) {
  if (version.regex) return new RegExp(version.regex, "mu").exec(read(file))[1];
  return version
    .split(".")
    .slice(1)
    .reduce((value, key) => value[key], workflowYaml.parseWorkflow(read(file)));
}

test("each Python tool has a lock with the pinned version and a hash for each package", () => {
  assert.ok(PYTHON_TOOLS.length > 5);
  for (const tool of PYTHON_TOOLS) {
    const { package: name } = tool.source;
    if (TOOLS_WITHOUT_LOCK[name]) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, lockOf(tool))), false, name);
      continue;
    }
    const packages = read(lockOf(tool)).replaceAll("\\\n", " ").trim().split("\n");
    assert.ok(
      packages.some((line) => line.startsWith(`${name}==${pinnedVersion(tool)} `)),
      name,
    );
    for (const line of packages) {
      assert.match(line, /^[\w.-]+==\S+(?: ;[^-]+)?(?: +--hash=sha256:[\da-f]{64})+$/u);
    }
  }
});

test("a raised Python version renews the lock of that tool and no other", () => {
  assert.deepEqual(POLICY.afterBump, [["bash", SCRIPT]]);
  const root = temporaryDirectories.makeTemporaryDirectory("renew-python-locks-");
  const uv =
    '#!/bin/sh\nprintf "%s\\n" "$*" >>arguments\nwhile [ "$1" != --output-file ]; do shift; done\ncat >"$2"\n';
  fs.mkdirSync(path.join(root, "bin"));
  fs.writeFileSync(path.join(root, "bin/uv"), uv, { mode: 0o755 });
  const [raised, untouched] = PYTHON_TOOLS.filter(
    ({ source }) => !TOOLS_WITHOUT_LOCK[source.package],
  );
  for (const tool of [raised, untouched]) {
    fs.mkdirSync(path.join(root, path.dirname(lockOf(tool))), { recursive: true });
    fs.writeFileSync(path.join(root, lockOf(tool)), "old\n");
  }
  const withoutLock = PYTHON_TOOLS.find(({ source }) => TOOLS_WITHOUT_LOCK[source.package]);
  const notPython = POLICY.tools["biome-static-analysis"];
  const ready = [raised, withoutLock, notPython].map((tool) => ({ version: "99.0.0", tool }));
  const renew = () =>
    execFileSync("bash", [path.join(REPO_ROOT, SCRIPT)], {
      cwd: root,
      env: {
        PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
        VERSION_BUMP_READY: JSON.stringify(ready),
        VERSION_BUMP_DEPENDENCIES_BEFORE: "2026-01-01T12:00:00+00:00",
      },
    });
  renew();
  const cutoff = `--exclude-newer 2026-01-01T12:00:00+00:00 --exclude-newer-package ${raised.source.package}=false`;
  assert.ok(fs.readFileSync(path.join(root, "arguments"), "utf8").includes(` ${cutoff} `));
  const lockIn = (tool) => fs.readFileSync(path.join(root, lockOf(tool)), "utf8");
  assert.equal(lockIn(raised), `${raised.source.package}==99.0.0\n`);
  assert.equal(lockIn(untouched), "old\n");
  assert.equal(fs.existsSync(path.join(root, lockOf(withoutLock))), false);

  fs.writeFileSync(path.join(root, "bin/uv"), "#!/bin/sh\nexit 3\n");
  assert.throws(renew, { status: 3 });
});
