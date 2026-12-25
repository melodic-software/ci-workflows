"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const {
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
wheels = [
    { url = "https://files.pythonhosted.org/packages/sample_pkg-1.2.3-py3-none-any.whl", hash = "sha256:${HASH}", size = 1234 },
]

[[package]]
name = "local-app"
version = "0.1.0"
source = { virtual = "." }
`;

const UV_LOCK_WITH_MARKER = `version = 1

[[package]]
name = "numpy"
version = "2.5.5"
source = { registry = "https://pypi.org/simple" }
resolution-markers = ["python_full_version >= '3.13'"]
wheels = [{ url = "https://files.pythonhosted.org/packages/numpy-2.5.5-py3-none-any.whl", hash = "sha256:${HASH}", size = 1234 }]
`;

function fakeUv() {
  return makePrograms({
    uv: `
printf '%s\\n' "$*" >>"$UV_CACHE_DIR/uv.log"
if [ "$1" = "venv" ]; then
  last=""
  for a in "$@"; do last="$a"; done
  mkdir -p "$last/bin"
  printf '#!/bin/sh\\nexit 0\\n' >"$last/bin/python"
  chmod +x "$last/bin/python"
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
  "root and nested uv.lock files are staged into isolated venvs without touching the checkout",
  withBwrap,
  async () => {
    const made = makeCheckout({
      "uv.lock": UV_LOCK,
      "research/scripts/uv.lock": UV_LOCK_WITH_MARKER,
    });
    const envFile = path.join(made.root, "github-env");
    const pathFile = path.join(made.root, "github-path");
    const { PATH } = fakeUv();

    const run = await runInstall(made, "python.sh", {
      PATH,
      GITHUB_ENV: envFile,
      GITHUB_PATH: pathFile,
    });

    assert.equal(run.code, 0, run.output);
    assert.equal(run.problems, "");
    assert.equal(run.changed, "");
    const cacheDir = path.join(run.temp, "agent-python", "cache");
    const calls = fs.readFileSync(path.join(cacheDir, "uv.log"), "utf8");
    assert.match(calls, /venv .*agent-python\/venv-0$/mu);
    assert.match(
      calls,
      /pip install .*--no-sources --default-index https:\/\/pypi\.org\/simple --only-binary=:all: --require-hashes/u,
    );
    const reqs = fs.readFileSync(path.join(cacheDir, "reqs.txt"), "utf8");
    assert.match(reqs, new RegExp(`sample-pkg==1\\.2\\.3 --hash=sha256:${HASH}`, "u"));
    assert.match(
      reqs,
      new RegExp(
        `numpy==2\\.5\\.5 ; \\(python_full_version >= '3\\.13'\\) --hash=sha256:${HASH}`,
        "u",
      ),
    );
    const exportedEnv = fs.readFileSync(envFile, "utf8");
    assert.match(exportedEnv, /^UV_CACHE_DIR=.*agent-python\/cache$/mu);
    assert.match(exportedEnv, /^VIRTUAL_ENV=.*agent-python\/venv-\d+$/mu);
    assert.match(fs.readFileSync(pathFile, "utf8"), /agent-python\/venv-\d+\/bin/u);
  },
);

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

  const run = await runInstall(made, "python.sh", { PATH });
  assertRefused(run, /disallowed source/u);
});

test("uv.lock with a non-PyPI wheel URL is refused", withBwrap, async () => {
  const badWheel = UV_LOCK.replace(
    "https://files.pythonhosted.org/packages/",
    "https://evil.invalid/packages/",
  );
  const made = makeCheckout({ "uv.lock": badWheel });
  const { PATH } = fakeUv();

  const run = await runInstall(made, "python.sh", { PATH });
  assertRefused(run, /unverified wheel URL or hash/u);
});
