"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

const INSTALL = "apt-get -o DPkg::Lock::Timeout=60 -o Acquire::Retries=3 -qq install -y";
const FAKES = {
  sudo: `printf '%s\\n' "$*" >>"$CALLS"
[[ $* == *" update" || ! -e "$STALE_LISTS" ]] || { rm "$STALE_LISTS"; exit 100; }
[[ $* != *" missing-from-apt"* ]]`,
  "dpkg-query": '[[ " $* " == *" present " ]] && printf installed',
};

function install(files, { hasStaleLists = false } = {}) {
  const root = makeTemporaryDirectory("system-packages-");
  const bin = path.join(root, "bin");
  const checkout = path.join(root, "checkout");
  for (const folder of [bin, checkout]) fs.mkdirSync(folder);
  for (const [name, body] of Object.entries(FAKES)) {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(checkout, name), text);
  }
  const calls = path.join(root, "calls");
  const staleLists = path.join(root, "stale-lists");
  if (hasStaleLists) fs.writeFileSync(staleLists, "");
  const { status, stdout, stderr } = spawnSync(
    "bash",
    [path.join(__dirname, "agent-stage-install-system-packages.sh")],
    {
      cwd: checkout,
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, CALLS: calls, STALE_LISTS: staleLists },
    },
  );
  const commands = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [];
  return { status, stdout, stderr, commands };
}

const packages = (...lines) => ["[bootstrap.packages]", ...lines, ""].join("\n");

test("the apt packages of both mise files are installed in one call, without those that are present", () => {
  const { status, stderr, commands } = install({
    "mise.toml": packages('"apt:jq" = "latest"', '"brew:jq" = "latest"'),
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
  assert.notEqual(install(files).status, 0);
});

for (const [name, text] of [
  ["an entry with options", packages('"apt:telnet" = { state = "absent" }')],
  ["a name that is an option of apt-get", packages('"apt:--allow-unauthenticated" = "latest"')],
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
