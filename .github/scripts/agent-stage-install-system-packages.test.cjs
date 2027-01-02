"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const INSTALL = "apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=3 -qq install -y";
const FAKES = {
  gh: 'printf "%s\\n" "$@" >"$API_CALL"; [[ -n "$API_ANSWER" ]] && printf "%s" "$API_ANSWER"',
  sudo: `printf '%s\\n' "$*" >>"$CALLS"
[[ $* == *" update" || ! -e "$STALE_LISTS" ]] || { rm "$STALE_LISTS"; exit 100; }
[[ $* != *" missing-from-apt"* ]]`,
  "dpkg-query": '[[ " $* " == *" present " ]] && printf installed',
};

function toApiAnswer(files) {
  const toBlob = (name) => (Object.hasOwn(files, name) ? { text: files[name] } : null);
  return JSON.stringify({
    data: { repository: { base: toBlob("mise.toml"), cloud: toBlob("mise.cloud.toml") } },
  });
}

function install(files, { hasStaleLists = false, apiAnswer = toApiAnswer(files) } = {}) {
  const root = makeTemporaryDirectory("system-packages-");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  for (const [name, body] of Object.entries(FAKES)) {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  const calls = path.join(root, "calls");
  const apiCall = path.join(root, "api-call");
  const staleLists = path.join(root, "stale-lists");
  if (hasStaleLists) fs.writeFileSync(staleLists, "");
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
        API_ANSWER: apiAnswer,
        API_CALL: apiCall,
        CALLS: calls,
        STALE_LISTS: staleLists,
      },
    },
  );
  const commands = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [];
  return { status, stdout, stderr, commands, apiCall: fs.readFileSync(apiCall, "utf8") };
}

const packages = (...lines) => ["[bootstrap.packages]", ...lines, ""].join("\n");

test("the apt packages of both mise files are installed in one call, without those that are present", () => {
  const { status, stderr, commands } = install({
    "mise.toml": packages('jq = "latest"', '"brew:jq" = "latest"'),
    "mise.cloud.toml": packages(
      '"apt:present" = "latest" # comment',
      '"apt:curl" = "8.5.0-2ubuntu10"',
      '"apt:gcc:arm64" = "latest"',
    ),
  });
  assert.equal(status, 0, stderr);
  assert.equal(commands.length, 1);
  assert.ok(
    commands[0].endsWith(`${INSTALL} --no-install-recommends jq curl=8.5.0-2ubuntu10 gcc:arm64`),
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

test("an entry can name its version in a table or be skipped", () => {
  const { status, stderr, commands } = install({
    "mise.toml": packages('"apt:zsh" = "latest"'),
    "mise.cloud.toml": packages(
      '"apt:zsh" = { skip = true }',
      '"apt:curl" = { version = "latest" }',
      '"apt:jq" = { version = "1.7.1", skip = false }',
    ),
  });
  assert.equal(status, 0, stderr);
  assert.match(commands[0], / --no-install-recommends curl jq=1\.7\.1$/u);
});

test("the declarations come from the trusted commit, without a checkout", () => {
  const { status, stderr, apiCall } = install({});
  assert.equal(status, 0, stderr);
  const ref = "a".repeat(40);
  for (const field of [
    "owner=octo-org",
    "name=octo-repo",
    `base=${ref}:mise.toml`,
    `cloud=${ref}:mise.cloud.toml`,
  ]) {
    assert.ok(apiCall.split("\n").includes(field), field);
  }
});

test("a failed read of the declarations stops the run", () => {
  const { status, commands } = install({}, { apiAnswer: "" });
  assert.notEqual(status, 0);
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
    ["zsh", "update", "zsh"],
  );
});

test("a package that apt does not have stops the run", () => {
  const files = { "mise.cloud.toml": packages('"apt:missing-from-apt" = "latest"') };
  const { status, stdout } = install(files);
  assert.equal(status, 1);
  assert.match(stdout, /^::error::apt-get .*: missing-from-apt$/mu);
});

for (const [name, text] of [
  ["an entry that removes a package", packages('"apt:telnet" = { state = "absent" }')],
  ["an entry for one system", packages('"apt:telnet" = { os = "linux", version = "latest" }')],
  ["a name that is an option of apt-get", packages('"apt:--allow-unauthenticated" = "latest"')],
  ["a name that makes apt-get remove a package", packages('"apt:curl-" = "latest"')],
  ["a version that holds an option", packages('"apt:curl" = "1 --allow-unauthenticated"')],
]) {
  test(`${name} stops the run before sudo is used`, () => {
    const { status, stdout, commands } = install({ "mise.cloud.toml": text });
    assert.equal(status, 1);
    assert.match(stdout, /^::error::\[bootstrap\.packages\] .* Fix: /u);
    assert.deepEqual(commands, []);
  });
}

test("a file that is not TOML stops the run", () => {
  const { status, stderr, commands } = install({ "mise.cloud.toml": "[bootstrap.packages\n" });
  assert.notEqual(status, 0);
  assert.match(stderr, /TOMLDecodeError/u);
  assert.deepEqual(commands, []);
});
