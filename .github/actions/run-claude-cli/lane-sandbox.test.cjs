"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const {
  makeTemporaryDirectory,
} = require("../../scripts/temporary-directories.cjs");
const { verifyManagedSettings } = require("./lane-sandbox.cjs");

const PINNED = {
  apiKeyHelper: "",
  allowManagedHooksOnly: true,
  env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
  permissions: { disableBypassPermissionsMode: "disable" },
};

const root = makeTemporaryDirectory("run-claude-cli-sandbox-");

test("verifyManagedSettings refuses symlinks, rejects non-regular files, and validates the opened descriptor", () => {
  const file = path.join(root, "managed-settings.json");
  fs.writeFileSync(file, JSON.stringify(PINNED));
  const asRoot = (mode) => () => ({ uid: 0, mode });

  const link = path.join(root, "managed-settings-link.json");
  fs.symlinkSync(file, link);
  assert.throws(
    () => verifyManagedSettings(link, { stat: asRoot(0o100644) }),
    /symbolic link/u,
  );

  const dir = path.join(root, "managed-settings-dir");
  fs.mkdirSync(dir);
  assert.throws(() => verifyManagedSettings(dir), /not a regular file/u);

  const calls = [];
  assert.throws(
    () =>
      verifyManagedSettings(file, {
        open: (target, flags) => {
          calls.push(["open", target, flags]);
          return 42;
        },
        fstat: (fd) => {
          calls.push(["fstat", fd]);
          return { isFile: () => true, uid: 1000, mode: 0o100644 };
        },
        read: () => {
          calls.push(["read"]);
          return JSON.stringify(PINNED);
        },
        close: (fd) => {
          calls.push(["close", fd]);
        },
      }),
    /not owned by root/u,
  );
  assert.equal(calls[0][0], "open");
  assert.equal(calls[0][1], file);
  assert.equal(
    calls[0][2],
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
  );
  assert.deepEqual(calls.slice(1), [
    ["fstat", 42],
    ["close", 42],
  ]);

  const okCalls = [];
  assert.doesNotThrow(() =>
    verifyManagedSettings(file, {
      open: () => 99,
      fstat: (fd) => {
        okCalls.push(["fstat", fd]);
        return { isFile: () => true, uid: 0, mode: 0o100644 };
      },
      read: (fd, enc) => {
        okCalls.push(["read", fd, enc]);
        return JSON.stringify(PINNED);
      },
      close: (fd) => {
        okCalls.push(["close", fd]);
      },
    }),
  );
  assert.deepEqual(okCalls, [
    ["fstat", 99],
    ["read", 99, "utf8"],
    ["close", 99],
  ]);
});
