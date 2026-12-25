import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { initFixtureRepo, runProbe, writeFiles, writePinnedTool } from "./git-fixture.mjs";
import { runStaticAnalysisCheck } from "./run.mjs";

const HASH = `--hash=sha256:${"a".repeat(64)}`;
const LOCKED = `# pins
pygments==2.21.0 ; python_version >= "3.12" \\
    ${HASH} \\
    ${HASH}
    # via x
`;
const RECORD_CALL = `#!/usr/bin/env bash
printf '%s\\t' "\${0##*/}" "$@" >>"$CALLS"
printf '\\n' >>"$CALLS"
`;
const FAKE_TY = `${RECORD_CALL}
packages=
previous=
for arg in "$@"; do
  [[ "$previous" == --python ]] && packages="$arg"
  previous="$arg"
done
[[ -n "$packages" ]] && exit 0
status=0
for file in "$@"; do
  if [[ "$file" == *.py ]] && grep -q '^import pygments' "$file"; then
    echo "$file:1:8: error[import-not-found] Cannot resolve imported module"
    status=1
  fi
done
exit "$status"
`;
const FAKE_UV = `${RECORD_CALL}
pwd >"$INSTALLED.cwd"
for arg in "$@"; do
  case "$arg" in --requirements=*) requirements="\${arg#--requirements=}" ;; esac
done
cat "$requirements" >>"$INSTALLED"
if [[ -n "\${UV_ERROR:-}" ]] && grep -q "\${UV_ERROR_FOR:-}" "$requirements"; then
  echo "$UV_ERROR" >&2
  exit 1
fi
`;

function scan(t, files, { mode = "enforcing", prepare = () => {}, env = {} } = {}) {
  const { dir, gitEnv } = initFixtureRepo(files);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ty-bin-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  prepare(dir);
  execFileSync("git", ["add", "--all"], { cwd: dir, env: gitEnv });
  writePinnedTool(bin, "ty", FAKE_TY);
  fs.writeFileSync(path.join(bin, "uv"), FAKE_UV, { mode: 0o755 });
  const calls = path.join(bin, "calls");
  const installed = path.join(bin, "installed");
  const result = runStaticAnalysisCheck({
    tool: "ty",
    rootDir: dir,
    baseRef: "HEAD",
    mode,
    env: {
      ...gitEnv,
      ...env,
      CALLS: calls,
      INSTALLED: installed,
      PATH: `${bin}:${gitEnv.PATH ?? ""}`,
    },
  });
  const recorded = fs
    .readFileSync(calls, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => line.trimEnd().split("\t"));
  return {
    result,
    uvCalls: recorded.filter(([name]) => name === "uv"),
    tyCalls: recorded.filter(([name]) => name === "ty"),
    installed: fs.existsSync(installed) ? fs.readFileSync(installed, "utf8") : "",
    installedFrom: fs.existsSync(`${installed}.cwd`)
      ? fs.readFileSync(`${installed}.cwd`, "utf8").trimEnd()
      : "",
  };
}

const filesOf = (call) => call.filter((arg) => arg.endsWith(".py"));
const packagesOf = (call) => (call.includes("--python") ? call[call.indexOf("--python") + 1] : "");

test("ty reads the hash-pinned packages beside a file from a folder of their own", (t) => {
  const { result, uvCalls, tyCalls, installed, installedFrom } = scan(t, {
    "tool/requirements.txt": LOCKED,
    "tool/a.py": "import pygments\n",
    "tool/b.py": "import pygments\n",
    "plain/c.py": "x = 1\n",
  });
  assert.equal(result.ok, true, result.errorMessage);
  assert.equal(installed, `pygments==2.21.0 ; python_version >= "3.12" ${HASH} ${HASH}\n`);
  assert.equal(uvCalls.length, 1);
  const [install] = uvCalls;
  for (const flag of [
    "--no-config",
    "--only-binary=:all:",
    "--require-hashes",
    "--no-compile-bytecode",
  ]) {
    assert.ok(install.includes(flag), flag);
  }
  assert.deepEqual(tyCalls.map(filesOf), [["plain/c.py"], ["tool/a.py", "tool/b.py"]]);
  const [plain, withPackages] = tyCalls.map(packagesOf);
  assert.equal(plain, "");
  assert.ok(install.includes(`--prefix=${withPackages}`));
  assert.equal(installedFrom, path.dirname(withPackages));
  assert.equal(fs.existsSync(installedFrom), false);
});

const OTHER_LOCKED = LOCKED.replace("2.21.0", "2.20.0");
const IMPORTS = { "tool/a.py": "import pygments\n" };
const PINNED_TOOL = { "tool/requirements.txt": LOCKED, ...IMPORTS };

test("the base scan reuses the packages of the head scan when the pins are the same", (t) => {
  const { uvCalls, tyCalls } = scan(t, PINNED_TOOL, {
    mode: "auto",
    prepare: (dir) => writeFiles(dir, { "tool/a.py": "x = 2\n" }),
  });
  assert.equal(uvCalls.length, 1);
  assert.equal(tyCalls.length, 2);
  assert.equal(packagesOf(tyCalls[0]), packagesOf(tyCalls[1]));
});

test("a change to the pins alone is judged against the pins of the base", (t) => {
  const { result, installed, tyCalls } = scan(t, PINNED_TOOL, {
    mode: "auto",
    prepare: (dir) => writeFiles(dir, { "tool/requirements.txt": OTHER_LOCKED }),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(installed.match(/==\S+/gu), ["==2.20.0", "==2.21.0"]);
  assert.deepEqual(tyCalls.map(filesOf), [["tool/a.py"], ["tool/a.py"]]);
  assert.notEqual(packagesOf(tyCalls[0]), packagesOf(tyCalls[1]));
});

for (const [how, prepare] of Object.entries({
  "deletes the pins": (dir) => fs.rmSync(path.join(dir, "tool/requirements.txt")),
  "drops a hash": (dir) => writeFiles(dir, { "tool/requirements.txt": "pygments==2.21.0\n" }),
  "moves the script away from its pins": (dir) => {
    fs.mkdirSync(path.join(dir, "other"));
    fs.renameSync(path.join(dir, "tool/a.py"), path.join(dir, "other/a.py"));
  },
})) {
  test(`a change that ${how} fails on the import that no longer resolves`, (t) => {
    const { result } = scan(t, PINNED_TOOL, { mode: "auto", prepare });
    assert.equal(result.ok, false);
    const [{ file, message }] = result.blockingFindings;
    assert.ok(
      message.includes(`pin it with its hash in ${path.dirname(file)}/requirements.txt`),
      message,
    );
  });
}

test("a renamed folder keeps the pins it had on the base", (t) => {
  const { result, tyCalls } = scan(t, PINNED_TOOL, {
    mode: "auto",
    prepare: (dir) => fs.renameSync(path.join(dir, "tool"), path.join(dir, "renamed")),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(
    tyCalls.map((call) => packagesOf(call) !== ""),
    [true, true],
  );
});

test("pins that cannot be installed on the base do not stop the change that corrects them", (t) => {
  const { result } = scan(
    t,
    { ...PINNED_TOOL, "tool/requirements.txt": OTHER_LOCKED },
    {
      mode: "auto",
      prepare: (dir) => writeFiles(dir, { "tool/requirements.txt": LOCKED }),
      env: { UV_ERROR: "Hash mismatch", UV_ERROR_FOR: "2.20.0" },
    },
  );
  assert.equal(result.ok, true);
});

test("a package without a wheel only leaves its import unresolved", (t) => {
  const write = t.mock.method(process.stderr, "write", () => true);
  const { result } = scan(
    t,
    { ...PINNED_TOOL, "tool/b.py": "x = 1\n" },
    {
      env: {
        UV_ERROR:
          "error: No solution found when resolving dependencies\n  cause: pygments==2.21.0 has no usable wheels",
      },
    },
  );
  assert.deepEqual(
    result.blockingFindings.map(({ file, code }) => [file, code]),
    [["tool/a.py", "import-not-found"]],
  );
  assert.match(
    write.mock.calls.map(({ arguments: [text] }) => text).join(""),
    /^\[notice\] tool\/requirements\.txt: .*pygments==2\.21\.0 has no usable wheels\. Fix: pin a version that has a wheel/u,
  );
});

test("any other failed installation fails the check and says what to do", (t) => {
  assert.throws(
    () => scan(t, PINNED_TOOL, { env: { UV_ERROR: "Hash mismatch" } }),
    /^Error: tool\/requirements\.txt: .*: Hash mismatch\. Fix: .*delete the file and write it with/u,
  );
});

test("the probe asks for uv when only ty is installed", (t) => {
  const { dir, gitEnv } = initFixtureRepo({ "a.py": "x = 1\n" });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "sa-ty-bin-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const find = (name) =>
    execFileSync("bash", ["-c", `command -v ${name}`], {
      encoding: "utf8",
    }).trim();
  for (const name of ["bash", "dirname", "git"]) {
    fs.symlinkSync(find(name), path.join(bin, name));
  }
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  writePinnedTool(bin, "ty", FAKE_TY);
  const env = { ...gitEnv, PATH: bin, TOOLS_LIST: "ty" };
  const needsUv = () => /^needs-uv=(.*)$/mu.exec(runProbe(dir, env, path.join(bin, "bash")))[1];
  assert.equal(needsUv(), "true");
  fs.writeFileSync(path.join(bin, "uv"), FAKE_UV, { mode: 0o755 });
  assert.equal(needsUv(), "false");
});

for (const entry of [
  "-e ./pkg",
  "--index-url https://index.invalid/simple",
  "-r other.txt",
  "./pkg",
  `pkg @ https://index.invalid/pkg-1.0-py3-none-any.whl ${HASH}`,
  `pkg==1.0 ${HASH} -e ./pkg`,
  `pkg==1.0 ; python_version > '3' -e ./pkg ${HASH}`,
  `pkg==1.0 ${HASH}\r-e ./pkg`,
  "# pins\r-e ./pkg",
  "# pins \\\n-e ./pkg",
  `pkg==\${VERSION} ${HASH}`,
  `pkg==1.* ${HASH}`,
  `pkg>=1.0 ${HASH}`,
  "pkg==1.0",
  "pkg",
]) {
  test(`ty installs nothing from a requirements file that holds ${JSON.stringify(entry)}`, (t) => {
    const { uvCalls, tyCalls } = scan(t, {
      "requirements.txt": `pygments==2.21.0 ${HASH}\n${entry}\n`,
      "a.py": "import pygments\n",
    });
    assert.deepEqual(uvCalls, []);
    assert.deepEqual(tyCalls.map(packagesOf), [""]);
  });
}

test("ty installs nothing from a requirements file that is a symbolic link", (t) => {
  const { uvCalls } = scan(
    t,
    { "locked.txt": LOCKED, "a.py": "import pygments\n" },
    {
      prepare: (dir) => fs.symlinkSync("locked.txt", path.join(dir, "requirements.txt")),
    },
  );
  assert.deepEqual(uvCalls, []);
});

const UV_LOCK_PYGMENTS = `version = 1
revision = 3

[[package]]
name = "pygments"
version = "2.21.0"
source = { registry = "https://pypi.org/simple" }
wheels = [
    { url = "https://files.pythonhosted.org/packages/pygments-2.21.0-py3-none-any.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 },
]

[[package]]
name = "my-app"
version = "0.1.0"
source = { virtual = "." }
`;

test("ty reads hash-pinned packages from an ancestor uv.lock when no requirements.txt sits beside the file", (t) => {
  const { result, uvCalls, tyCalls, installed } = scan(t, {
    "uv.lock": UV_LOCK_PYGMENTS,
    "src/app/a.py": "import pygments\n",
    "src/app/b.py": "import pygments\n",
  });
  assert.equal(result.ok, true, result.errorMessage);
  assert.equal(uvCalls.length, 1);
  assert.equal(installed, `pygments==2.21.0 ${HASH}\n`);
  assert.deepEqual(tyCalls.map(filesOf), [["src/app/a.py", "src/app/b.py"]]);
  assert.notEqual(packagesOf(tyCalls[0]), "");
});

test("a change to an ancestor uv.lock triggers ty re-check of descendant Python files", (t) => {
  const updatedLock = UV_LOCK_PYGMENTS.replaceAll("2.21.0", "2.20.0");
  const { result, installed, tyCalls } = scan(
    t,
    {
      "research/scripts/uv.lock": UV_LOCK_PYGMENTS,
      "research/scripts/sub/analyze.py": "import pygments\n",
    },
    {
      mode: "auto",
      prepare: (dir) => writeFiles(dir, { "research/scripts/uv.lock": updatedLock }),
    },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(installed.match(/==\S+/gu), ["==2.20.0", "==2.21.0"]);
  assert.deepEqual(tyCalls.map(filesOf), [
    ["research/scripts/sub/analyze.py"],
    ["research/scripts/sub/analyze.py"],
  ]);
  assert.notEqual(packagesOf(tyCalls[0]), packagesOf(tyCalls[1]));
});

test("ty installs nothing from a uv.lock that references a git source", (t) => {
  const badLock = `version = 1

[[package]]
name = "pygments"
version = "2.21.0"
source = { git = "https://github.com/pygments/pygments" }
wheels = []
`;
  const { uvCalls, tyCalls } = scan(t, {
    "uv.lock": badLock,
    "src/a.py": "import pygments\n",
  });
  assert.deepEqual(uvCalls, []);
  assert.deepEqual(tyCalls.map(packagesOf), [""]);
});

test("ty installs nothing from a uv.lock that is a symbolic link", (t) => {
  const { uvCalls } = scan(
    t,
    { "real.lock": UV_LOCK_PYGMENTS, "src/a.py": "import pygments\n" },
    {
      prepare: (dir) => fs.symlinkSync("real.lock", path.join(dir, "uv.lock")),
    },
  );
  assert.deepEqual(uvCalls, []);
});

test("ty preserves single-line resolution-markers and wheels arrays in uv.lock", (t) => {
  const inlineLock = `version = 1

[[package]]
name = "pygments"
version = "2.21.0"
source = { registry = "https://pypi.org/simple" }
resolution-markers = ["sys_platform == 'linux'"]
wheels = [{ url = "https://files.pythonhosted.org/packages/pygments-2.21.0-py3-none-any.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]
`;
  const { result, installed } = scan(t, {
    "uv.lock": inlineLock,
    "src/a.py": "import pygments\n",
  });
  assert.equal(result.ok, true, result.errorMessage);
  assert.equal(installed, `pygments==2.21.0 ; ((sys_platform == 'linux')) ${HASH}\n`);
});

test("ty skips dynamic-version local projects and preserves dependency-edge platform markers in uv.lock", (t) => {
  const lockWithEdge = `version = 1

[[package]]
name = "my-app"
source = { virtual = "." }
dependencies = [
    { name = "pygments" },
    { name = "pywin32", marker = "sys_platform == 'win32'" },
]

[[package]]
name = "pygments"
version = "2.21.0"
source = { registry = "https://pypi.org/simple" }
wheels = [{ url = "https://files.pythonhosted.org/packages/pygments-2.21.0-py3-none-any.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]

[[package]]
name = "pywin32"
version = "308"
source = { registry = "https://pypi.org/simple" }
wheels = [{ url = "https://files.pythonhosted.org/packages/pywin32-308-win_amd64.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]
`;
  const { result, installed } = scan(t, {
    "uv.lock": lockWithEdge,
    "src/a.py": "import pygments\n",
  });
  assert.equal(result.ok, true, result.errorMessage);
  assert.equal(
    installed,
    `pygments==2.21.0 ${HASH}\npywin32==308 ; ((sys_platform == 'win32')) ${HASH}\n`,
  );
});

test("ty parenthesizes multi-parent OR conditions before ANDing child markers and parses nested-brace forked edges", (t) => {
  const multiParentLock = `version = 1

[[package]]
name = "my-app"
source = { virtual = "." }
dependencies = [
    { name = "mid", version = "1.0.0", source = { registry = "https://pypi.org/simple" }, marker = "python_version >= '3.12'" },
    { name = "mid", version = "1.0.0", source = { registry = "https://pypi.org/simple" }, marker = "python_version >= '3.13'" },
]

[[package]]
name = "mid"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "pywin32", marker = "sys_platform == 'win32'" },
]
wheels = [{ url = "https://files.pythonhosted.org/packages/mid-1.0.0-py3-none-any.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]

[[package]]
name = "pywin32"
version = "308"
source = { registry = "https://pypi.org/simple" }
wheels = [{ url = "https://files.pythonhosted.org/packages/pywin32-308-win_amd64.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]
`;
  const { result, installed } = scan(t, {
    "uv.lock": multiParentLock,
    "src/a.py": "x = 1\n",
  });
  assert.equal(result.ok, true, result.errorMessage);
  assert.match(
    installed,
    /pywin32==308 ; \(\(\(python_version >= '3\.12'\) and \(sys_platform == 'win32'\)\) or \(\(python_version >= '3\.13'\) and \(sys_platform == 'win32'\)\)\)/u,
  );
});

test("ty ignores package.metadata requires-dist and accepts hyphenated extra markers on real edges", (t) => {
  const lockWithMetadata = `version = 1

[[package]]
name = "my-app"
source = { virtual = "." }
dependencies = [
    { name = "pygments", marker = "extra == 'extra-5-foo-cpu' and sys_platform == 'linux'" },
]

[package.metadata]
requires-dist = [
    { name = "pywin32", marker = "sys_platform == 'win32' and extra == 'dev-tools'" },
]

[[package]]
name = "pygments"
version = "2.21.0"
source = { registry = "https://pypi.org/simple" }
wheels = [{ url = "https://files.pythonhosted.org/packages/pygments-2.21.0-py3-none-any.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]

[[package]]
name = "pywin32"
version = "308"
source = { registry = "https://pypi.org/simple" }
wheels = [{ url = "https://files.pythonhosted.org/packages/pywin32-308-win_amd64.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]
`;
  const { result, installed } = scan(t, {
    "uv.lock": lockWithMetadata,
    "src/a.py": "x = 1\n",
  });
  assert.equal(result.ok, true, result.errorMessage);
  assert.match(
    installed,
    /pygments==2\.21\.0 ; \(\(extra == 'extra-5-foo-cpu' and sys_platform == 'linux'\)\)/u,
  );
  assert.match(installed, new RegExp(`pywin32==308 ${HASH}`, "u"));
});

test("ty converges cleanly on a marked dependency cycle with two back edges", (t) => {
  const cyclicLock = `version = 1

[[package]]
name = "my-app"
source = { virtual = "." }
dependencies = [
    { name = "pkg-a", marker = "python_version >= '3.12'" },
]

[[package]]
name = "pkg-a"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "pkg-b" },
    { name = "pkg-c" },
]
wheels = [{ url = "https://files.pythonhosted.org/packages/pkg_a-1.0.0-py3-none-any.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]

[[package]]
name = "pkg-b"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "pkg-a", marker = "sys_platform == 'linux'" },
]
wheels = [{ url = "https://files.pythonhosted.org/packages/pkg_b-1.0.0-py3-none-any.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]

[[package]]
name = "pkg-c"
version = "1.0.0"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "pkg-a", marker = "sys_platform == 'darwin'" },
]
wheels = [{ url = "https://files.pythonhosted.org/packages/pkg_c-1.0.0-py3-none-any.whl", hash = "sha256:${"a".repeat(64)}", size = 1000 }]
`;
  const { result, installed } = scan(t, {
    "uv.lock": cyclicLock,
    "src/a.py": "x = 1\n",
  });
  assert.equal(result.ok, true, result.errorMessage);
  assert.match(
    installed,
    new RegExp(`pkg-a==1\\.0\\.0 ; \\(\\(python_version >= '3\\.12'\\)\\) ${HASH}`, "u"),
  );
});

test("uv.lock installation errors direct users to pyproject.toml and uv lock", (t) => {
  assert.throws(
    () =>
      scan(
        t,
        { "uv.lock": UV_LOCK_PYGMENTS, "src/a.py": "import pygments\n" },
        { env: { UV_ERROR: "Hash mismatch" } },
      ),
    /pyproject\.toml.*uv lock/u,
  );
});
