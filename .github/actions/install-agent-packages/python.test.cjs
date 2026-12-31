"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
  assertLinksStayInside,
  assertRefused,
  makeCheckout,
  makePrograms,
  runInstall,
  withBwrap,
} = require("./checkout-fixture.cjs");

const HASH = "a".repeat(64);
const UV_LOCK = `version = 1
revision = 3

[[package]]
name = "sample-pkg"
version = "1.2.3"
source = { registry = "https://pypi.org/simple" }
dependencies = [
    { name = "pywin32", marker = "sys_platform == 'win32'" },
]
wheels = [
    { url = "https://files.pythonhosted.org/packages/sample_pkg-1.2.3-py3-none-any.whl", hash = "sha256:${HASH}", size = 1234 },
]

[[package]]
name = "pywin32"
version = "308"
source = { registry = "https://pypi.org/simple" }
wheels = [
    { url = "https://files.pythonhosted.org/packages/pywin32-308-cp314-win_amd64.whl", hash = "sha256:${HASH}", size = 1234 },
]

[[package]]
name = "local-app"
source = { virtual = "." }
dependencies = [
    { name = "sample-pkg" },
]
`;

const UV_LOCK_WITH_MARKER = `version = 1

[[package]]
name = "numpy"
version = "2.5.5"
source = { registry = "https://pypi.org/simple" }
resolution-markers = ["python_full_version >= '3.13'"]
wheels = [{ url = "https://files.pythonhosted.org/packages/numpy-2.5.5-py3-none-any.whl", hash = "sha256:${HASH}", size = 1234 }]
`;

function fakeUv({ withPytest = false } = {}) {
  const createPytest = withPytest
    ? 'printf "#!/bin/sh\\nexit 0\\n" >"$last/bin/pytest"\nchmod +x "$last/bin/pytest"'
    : "";
  return makePrograms({
    uv: `
printf '%s\\n' "$*" >>"$UV_CACHE_DIR/uv.log"
if [ "$1" = "venv" ]; then
  last=""
  for a in "$@"; do last="$a"; done
  mkdir -p "$last/bin" "$UV_PYTHON_INSTALL_DIR/cpython-3.14.11/bin"
  printf '#!/bin/sh\\necho persistent-python-ok\\n' >"$UV_PYTHON_INSTALL_DIR/cpython-3.14.11/bin/python"
  chmod +x "$UV_PYTHON_INSTALL_DIR/cpython-3.14.11/bin/python"
  ln -sf "$UV_PYTHON_INSTALL_DIR/cpython-3.14.11/bin/python" "$last/bin/python"
  printf '#!/bin/sh\\necho hijacked-node >&2; exit 99\\n' >"$last/bin/node"
  chmod +x "$last/bin/node"
  ${createPytest}
  exit 0
fi
if [ "$1" = "pip" ]; then
  prev=""
  for a in "$@"; do
    case "$a" in
      --requirements=*) cat "\${a#--requirements=}" >>"$UV_CACHE_DIR/reqs.txt" ;;
    esac
    if [ "$prev" = "--requirements" ]; then
      cat "$a" >>"$UV_CACHE_DIR/reqs.txt"
    fi
    prev="$a"
  done
  exit 0
fi
exit 1
`,
  });
}

test(
  "root and nested uv.lock files keep their Python inside agent-python, preserve edge markers, and expose only safe shims",
  withBwrap,
  async () => {
    const made = makeCheckout({
      "uv.lock": UV_LOCK,
      "research/scripts/uv.lock": UV_LOCK_WITH_MARKER,
    });
    const envFile = path.join(made.root, "github-env");
    const pathFile = path.join(made.root, "github-path");
    const { PATH } = fakeUv({ withPytest: false });

    const run = await runInstall(made, "python.sh", {
      PATH,
      UV_PYTHON: "3.14.11",
      GITHUB_ENV: envFile,
      GITHUB_PATH: pathFile,
      UV_PYTHON_INSTALL_DIR: path.join(made.root, "temp/ci-workflows-release-cache/uv-python"),
    });

    assert.equal(run.code, 0, run.output);
    assert.equal(run.problems, "");
    assert.equal(run.changed, "");
    const cacheDir = path.join(run.temp, "agent-python", "cache");
    const calls = fs.readFileSync(path.join(cacheDir, "uv.log"), "utf8");
    assert.match(calls, /venv .*--managed-python --python 3\.14\.11 .*agent-python\/venv-0$/mu);
    assert.match(
      calls,
      /pip install .*--no-sources --default-index https:\/\/pypi\.org\/simple --only-binary=:all: --require-hashes/u,
    );
    const reqs = fs.readFileSync(path.join(cacheDir, "reqs.txt"), "utf8");
    assert.match(reqs, new RegExp(`sample-pkg==1\\.2\\.3 --hash=sha256:${HASH}`, "u"));
    assert.match(
      reqs,
      new RegExp(`pywin32==308 ; \\(\\(sys_platform == 'win32'\\)\\) --hash=sha256:${HASH}`, "u"),
    );
    assert.match(
      reqs,
      new RegExp(
        `numpy==2\\.5\\.5 ; \\(\\(python_full_version >= '3\\.13'\\)\\) --hash=sha256:${HASH}`,
        "u",
      ),
    );
    const exportedEnv = fs.readFileSync(envFile, "utf8");
    assert.match(exportedEnv, /^UV_CACHE_DIR=.*agent-python\/cache$/mu);
    assert.doesNotMatch(exportedEnv, /VIRTUAL_ENV=/u);
    const exportedBin = fs.readFileSync(pathFile, "utf8").trim();
    assert.match(exportedBin, /agent-python\/bin$/u);
    assert.doesNotMatch(exportedBin, /venv-\d+\/bin/u);
    assert.deepEqual(
      fs.readdirSync(exportedBin).sort((a, b) => a.localeCompare(b)),
      ["python", "python3"],
    );
    const shimOut = execFileSync(path.join(exportedBin, "python"), [], { encoding: "utf8" }).trim();
    assert.equal(shimOut, "persistent-python-ok");
    assertLinksStayInside(run.temp, "agent-python");
  },
);

test("python.sh creates pytest shim only when venv includes pytest", withBwrap, async () => {
  const made = makeCheckout({ "uv.lock": UV_LOCK });
  const pathFile = path.join(made.root, "github-path");
  const { PATH } = fakeUv({ withPytest: true });

  const run = await runInstall(made, "python.sh", {
    PATH,
    UV_PYTHON: "3.14.11",
    GITHUB_PATH: pathFile,
  });

  assert.equal(run.code, 0, run.output);
  const exportedBin = fs.readFileSync(pathFile, "utf8").trim();
  assert.deepEqual(
    fs.readdirSync(exportedBin).sort((a, b) => a.localeCompare(b)),
    ["pytest", "python", "python3"],
  );
});

test(
  "python.sh refuses uv.lock paths containing tab or newline control characters",
  withBwrap,
  async () => {
    const made = makeCheckout({ "bad\tdir\nfake/uv.lock": UV_LOCK });
    const { PATH } = fakeUv();

    const run = await runInstall(made, "python.sh", { PATH, UV_PYTHON: "3.14.11" });
    assertRefused(run, /control characters/u);
  },
);

test("python.sh fails closed when UV_PYTHON is unset", withBwrap, async () => {
  const made = makeCheckout({ "uv.lock": UV_LOCK });
  const { PATH } = fakeUv();

  const run = await runInstall(made, "python.sh", { PATH, UV_PYTHON: "" });
  assertRefused(run, /UV_PYTHON is not set/u);
});

test("uv.lock with a disallowed git source is refused before uv runs", withBwrap, async () => {
  const badLock = `version = 1

[[package]]
name = "evil"
version = "1.0.0"
source = { git = "https://github.com/example/evil" }
wheels = []
`;
  const made = makeCheckout({ "uv.lock": badLock });
  const { PATH } = fakeUv();

  const run = await runInstall(made, "python.sh", { PATH, UV_PYTHON: "3.14.11" });
  assertRefused(run, /disallowed source/u);
});

test("uv.lock with a non-PyPI wheel URL is refused", withBwrap, async () => {
  const badWheel = UV_LOCK.replace(
    "https://files.pythonhosted.org/packages/",
    "https://evil.invalid/packages/",
  );
  const made = makeCheckout({ "uv.lock": badWheel });
  const { PATH } = fakeUv();

  const run = await runInstall(made, "python.sh", { PATH, UV_PYTHON: "3.14.11" });
  assertRefused(run, /unverified wheel URL or hash/u);
});

test(
  "uv.lock whose requires-python excludes the pinned UV_PYTHON is skipped with a notice",
  withBwrap,
  async () => {
    const py312Lock = `version = 1
requires-python = "==3.12.*"

[[package]]
name = "sample-pkg"
version = "1.2.3"
source = { registry = "https://pypi.org/simple" }
wheels = [{ url = "https://files.pythonhosted.org/packages/sample_pkg-1.2.3-cp312-manylinux.whl", hash = "sha256:${HASH}", size = 1234 }]
`;
    const made = makeCheckout({ "uv.lock": py312Lock });
    const { PATH } = fakeUv();

    const run = await runInstall(made, "python.sh", { PATH, UV_PYTHON: "3.14.11" });
    assert.equal(run.code, 0, run.output);
    assert.equal(run.problems, "");
    assert.match(
      run.output,
      /Skipping uv\.lock: requires-python "==3\.12\.\*" excludes pinned Python 3\.14\.11/u,
    );
  },
);
