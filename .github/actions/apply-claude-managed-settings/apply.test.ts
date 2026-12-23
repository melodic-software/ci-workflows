import assert from "node:assert/strict";
import test from "node:test";

import { applyDropIn, applyManagedSettings, main } from "./apply.ts";

test("applyManagedSettings validates settings then installs root-owned 644 managed-settings.json", () => {
  const calls: Array<{
    command: string;
    args: readonly string[];
    input?: string;
  }> = [];
  const rc = applyManagedSettings(
    { SETTINGS: '{"apiKeyHelper":""}' },
    {
      nodePath: "node",
      actionDir: "/actions/apply-claude-managed-settings",
      spawn: (command, args, options) => {
        calls.push({
          command,
          args,
          ...(options.input !== undefined ? { input: options.input } : {}),
        });
        return { status: 0, stdout: "", stderr: "" };
      },
      writeStdout: () => {},
      writeStderr: () => {},
    },
  );
  assert.equal(rc, 0);
  assert.deepEqual(
    calls.map((c) => [c.command, ...c.args]),
    [
      ["node", "/actions/run-claude-cli/managed-settings.cjs"],
      ["sudo", "-n", "true"],
      [
        "sudo",
        "install",
        "-d",
        "-o",
        "root",
        "-g",
        "root",
        "-m",
        "755",
        "/etc/claude-code",
      ],
      ["sudo", "tee", "/etc/claude-code/managed-settings.json"],
      ["sudo", "chown", "root:root", "/etc/claude-code/managed-settings.json"],
      ["sudo", "chmod", "644", "/etc/claude-code/managed-settings.json"],
    ],
  );
  assert.equal(calls[3]?.input, '{"apiKeyHelper":""}\n');
});

test("applyManagedSettings fails closed without writing when sudo is unavailable", () => {
  const stdout: string[] = [];
  const calls: string[] = [];
  const rc = applyManagedSettings(
    { SETTINGS: "{}" },
    {
      nodePath: "node",
      actionDir: "/actions/apply-claude-managed-settings",
      spawn: (command, args) => {
        calls.push(`${command} ${args.join(" ")}`);
        if (command === "sudo" && args[0] === "-n") {
          return { status: 1, stdout: "", stderr: "" };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      writeStdout: (chunk) => stdout.push(chunk),
      writeStderr: () => {},
    },
  );
  assert.equal(rc, 1);
  assert.match(stdout.join(""), /sudo is unavailable/u);
  assert.equal(calls.length, 2);
});

test("applyDropIn fails closed without invoking sudo when drop-in validation fails", () => {
  const stdout: string[] = [];
  const calls: string[] = [];
  const rc = applyDropIn(
    { DROP_IN_FILE: "bad.json", DROP_IN_NAME: "x" },
    {
      nodePath: "node",
      actionDir: "/actions/apply-claude-managed-settings",
      spawn: (command) => {
        calls.push(command);
        return {
          status: 1,
          stdout: "::error title=apply-claude-managed-settings::bad\n",
          stderr: "",
        };
      },
      writeStdout: (chunk) => stdout.push(chunk),
      writeStderr: () => {},
    },
  );
  assert.equal(rc, 1);
  assert.deepEqual(calls, ["node"]);
  assert.match(
    stdout.join(""),
    /::error title=apply-claude-managed-settings::bad/u,
  );
});

test("main rejects unknown mode", () => {
  const stderr: string[] = [];
  const rc = main(["unknown"], {}, { writeStderr: (c) => stderr.push(c) });
  assert.equal(rc, 1);
  assert.match(stderr.join(""), /expected mode 'settings' or 'drop-in'/u);
});

test("applyDropIn stops at the first failing sudo step and returns its status", () => {
  const stderr: string[] = [];
  const calls: Array<{ line: string; input: string | undefined }> = [];
  const rc = applyDropIn(
    { DROP_IN_NAME: "x" },
    {
      nodePath: "node",
      actionDir: "/actions/apply-claude-managed-settings",
      spawn: (command, args, options) => {
        calls.push({
          line: [command, ...args].join(" "),
          input: options.input,
        });
        return args[0] === "chown"
          ? { status: 4, stdout: "", stderr: "chown refused\n" }
          : { status: 0, stdout: "checked", stderr: "" };
      },
      writeStdout: () => {},
      writeStderr: (chunk) => stderr.push(chunk),
    },
  );
  const target = "/etc/claude-code/managed-settings.d/x.json";
  assert.equal(rc, 4);
  assert.deepEqual(stderr, ["chown refused\n"]);
  assert.deepEqual(calls, [
    {
      line: "node /actions/apply-claude-managed-settings/drop-in.cjs",
      input: undefined,
    },
    { line: "sudo -n true", input: undefined },
    {
      line: "sudo install -d -o root -g root -m 755 /etc/claude-code /etc/claude-code/managed-settings.d",
      input: undefined,
    },
    { line: `sudo tee ${target}`, input: "checked" },
    { line: `sudo chown root:root ${target}`, input: undefined },
  ]);
});
