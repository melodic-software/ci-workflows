"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const INSTALL = "apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=3 -qq install -y";
const FAKES = {
  gh: `printf '%s\\n' "$@" END >>"$API_CALLS"
if (($(grep -cx END "$API_CALLS") <= API_FAILURES)); then
  echo "gh: Bad Gateway (HTTP 502)" >&2
  exit 1
fi
printf '%s' "$API_ANSWER"`,
  sudo: `printf '%s\\n' "$*" >>"$CALLS"
if [[ $* == *" update" ]]; then
  [[ -z "$IS_MIRROR_DOWN" ]] || exit 100
  rm -f "$STALE_LISTS"
  exit 0
fi
if [[ $* == *" dpkg --configure -a" ]]; then
  rm -f "$INTERRUPTED_DPKG"
  exit 0
fi
[[ ! -e "$STALE_LISTS" && ! -e "$INTERRUPTED_DPKG" && $* != *" broken"* ]]`,
  "apt-cache": `[[ "$*" == pkgnames ]] && printf '%s\\n' jq g++ gcc curl zsh broken libc6 libc6.1-dev
[[ -e "$STALE_LISTS" ]] || echo new-package`,
  "dpkg-query": '[[ " $* " == *" present " ]] && printf installed',
};

function toApiAnswer(files) {
  const toBlob = (name) => (Object.hasOwn(files, name) ? { text: files[name] } : null);
  return JSON.stringify({
    data: { repository: { base: toBlob("mise.toml"), cloud: toBlob("mise.cloud.toml") } },
  });
}

function install(
  files,
  { hasStaleLists = false, isMirrorDown = false, hasInterruptedDpkg = false, apiFailures = 0 } = {},
) {
  const root = makeTemporaryDirectory("system-packages-");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const [name, body] of Object.entries(FAKES)) {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  const calls = path.join(root, "calls");
  const apiCalls = path.join(root, "api-calls");
  const staleLists = path.join(root, "stale-lists");
  if (hasStaleLists) fs.writeFileSync(staleLists, "");
  const interruptedDpkg = path.join(root, "interrupted-dpkg");
  if (hasInterruptedDpkg) fs.writeFileSync(interruptedDpkg, "");
  const { status, stdout, stderr } = spawnSync(
    "bash",
    [path.join(__dirname, "agent-stage-install-system-packages.sh")],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "octo-org/octo-repo",
        TRUSTED_REF: "a".repeat(40),
        API_ANSWER: toApiAnswer(files),
        API_CALLS: apiCalls,
        API_FAILURES: String(apiFailures),
        GH_API_RETRY_BASE_SECONDS: "0",
        CALLS: calls,
        STALE_LISTS: staleLists,
        IS_MIRROR_DOWN: isMirrorDown ? "true" : "",
        INTERRUPTED_DPKG: interruptedDpkg,
      },
    },
  );
  const commands = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [];
  const reads = fs.readFileSync(apiCalls, "utf8").trimEnd().split("\n");
  return { status, stdout, stderr, commands, reads };
}

const packages = (...lines) => ["[bootstrap.packages]", ...lines, ""].join("\n");

test("the apt packages of both mise files are installed in one call, without those that are present", () => {
  const { status, stderr, commands } = install({
    "mise.toml": packages('"apt:jq" = "latest"', '"brew:jq" = "latest"'),
    "mise.cloud.toml": packages(
      '"apt:present" = "latest" # comment',
      '"apt:g++" = "latest"',
      '"apt:gcc:arm64" = "latest"',
    ),
  });
  assert.equal(status, 0, stderr);
  assert.equal(commands.length, 1);
  assert.ok(
    commands[0].endsWith(`${INSTALL} --no-install-recommends jq g++ gcc:arm64`),
    commands[0],
  );
});

test("the cloud file replaces an entry of the other file, as in mise", () => {
  const { status, stderr, commands } = install({
    "mise.toml": packages('"apt:curl" = "8.5.0-2ubuntu10"'),
    "mise.cloud.toml": packages('"apt:curl" = "latest"'),
  });
  assert.equal(status, 0, stderr);
  assert.match(commands[0], / --no-install-recommends curl$/u);
});

test("the declarations come from the trusted commit, without a checkout", () => {
  const { status, stderr, reads } = install({});
  assert.equal(status, 0, stderr);
  const ref = "a".repeat(40);
  for (const field of [
    "owner=octo-org",
    "name=octo-repo",
    `base=${ref}:mise.toml`,
    `cloud=${ref}:mise.cloud.toml`,
  ]) {
    assert.ok(reads.includes(field), field);
  }
});

test("a short failure of the API is retried", () => {
  const files = { "mise.cloud.toml": packages('"apt:zsh" = "latest"') };
  const { status, stdout, commands } = install(files, { apiFailures: 2 });
  assert.equal(status, 0, stdout);
  assert.equal(commands.length, 1);
});

test("a read of the declarations that keeps failing stops the run", () => {
  const { status, stdout, commands, reads } = install({}, { apiFailures: 9 });
  assert.equal(status, 1);
  assert.match(stdout, /^::error::.* cannot read mise\.toml .*HTTP 502.* Fix: /mu);
  assert.equal(reads.filter((line) => line === "END").length, 3);
  assert.deepEqual(commands, []);
});

test("nothing runs when no package is missing", () => {
  for (const files of [
    {},
    { "mise.toml": '[tools]\nnode = "24"\n' },
    { "mise.cloud.toml": packages('"apt:present" = "latest"') },
  ]) {
    const { status, stderr, commands } = install(files);
    assert.equal(status, 0, stderr);
    assert.deepEqual(commands, []);
  }
});

test("a failed install refreshes the package lists and tries again", () => {
  const files = { "mise.cloud.toml": packages('"apt:zsh" = "latest"') };
  const { status, stderr, commands } = install(files, { hasStaleLists: true });
  assert.equal(status, 0, stderr);
  assert.deepEqual(
    commands.map((command) => command.split(" ").slice(-1)[0]),
    ["zsh", "-a", "update", "zsh"],
  );
});

test("an install that stopped in the middle is repaired before the next one", () => {
  const files = { "mise.cloud.toml": packages('"apt:zsh" = "latest"') };
  const { status, stdout, commands } = install(files, { hasInterruptedDpkg: true });
  assert.equal(status, 0, stdout);
  assert.ok(commands[1].endsWith(" dpkg --configure -a"), commands[1]);
});

test("a package that only the refreshed lists have is installed", () => {
  const files = { "mise.cloud.toml": packages('"apt:new-package" = "latest"') };
  const { status, stdout, commands } = install(files, { hasStaleLists: true });
  assert.equal(status, 0, stdout);
  assert.deepEqual(
    commands.map((command) => command.split(" ").slice(-1)[0]),
    ["update", "new-package"],
  );
});

test("a name that is missing because the lists could not be refreshed is not called wrong", () => {
  const files = { "mise.cloud.toml": packages('"apt:new-package" = "latest"') };
  const { status, stdout } = install(files, { hasStaleLists: true, isMirrorDown: true });
  assert.equal(status, 1);
  assert.match(stdout, /^::error::.* Fix: start the run again, .*: new-package$/mu);
  assert.doesNotMatch(stdout, /correct the name/u);
});

test("a name that apt-get would read as a pattern is never installed", () => {
  for (const name of ["libc6.", "lib.6", "libc6+", "missing-from-apt"]) {
    const files = { "mise.cloud.toml": packages(`"apt:${name}" = "latest"`) };
    const { status, stdout, commands } = install(files);
    assert.equal(status, 1);
    assert.match(stdout, /^::error::.* does not list under exactly this name\. Fix: /mu);
    assert.ok(stdout.endsWith(`: ${name}\n`), stdout);
    assert.ok(!commands.some((command) => command.includes(" install ")), name);
  }
});

test("a package that apt-get cannot install stops the run", () => {
  const files = { "mise.cloud.toml": packages('"apt:broken" = "latest"') };
  const { status, stdout } = install(files);
  assert.equal(status, 1);
  assert.match(stdout, /^::error::apt-get .*: broken$/mu);
});

for (const [name, text] of [
  ["an entry with options", packages('"apt:telnet" = { state = "absent" }')],
  ["an entry without a package manager", packages('telnet = "latest"')],
  ["a name that is an option of apt-get", packages('"apt:--allow-unauthenticated" = "latest"')],
  ["a name that makes apt-get remove a package", packages('"apt:curl-" = "latest"')],
  ["a version", packages('"apt:curl" = "8.5.0-2ubuntu10"')],
]) {
  test(`${name} stops the run before sudo is used`, () => {
    const { status, stdout, commands } = install({ "mise.cloud.toml": text });
    assert.equal(status, 1);
    assert.match(stdout, /^::error::.* \[bootstrap\.packages\], .* Fix: /u);
    assert.deepEqual(commands, []);
  });
}

test("a file that is not TOML stops the run", () => {
  const { status, stderr, commands } = install({ "mise.cloud.toml": "[bootstrap.packages\n" });
  assert.notEqual(status, 0);
  assert.match(stderr, /TOMLDecodeError/u);
  assert.deepEqual(commands, []);
});
