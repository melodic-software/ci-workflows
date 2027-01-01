import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MAX_STDOUT_LINE_BYTES } from "./constants.ts";
import {
  createProcessTransport,
  HANDOFF_REASONS,
  handoffReason,
  judgeLeg,
  linesToMessages,
  MAX_OUTPUT_MAX_BYTES,
  resolveAdapterHandoff,
  withFileCommandLock,
  wrapCommandWithBwrapRoBind,
} from "./index.ts";
import { withBwrap } from "./runtime-isolation-guard.fixture.ts";

test(
  "bwrap --ro-bind blocks a child process from chmod u+w and writing a locked file-command target",
  withBwrap,
  async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bwrap-ro-bind-"));
    try {
      const ghOutput = path.join(tmp, "gh-output");
      fs.writeFileSync(ghOutput, "original=1\n", { mode: 0o644 });
      const transport = createProcessTransport();
      const attemptScript = `
        const fs = require("node:fs");
        const target = process.argv[1];
        const results = {};
        try { fs.chmodSync(target, 0o644); results.chmod = "ok"; } catch (e) { results.chmod = e.code; }
        try { fs.appendFileSync(target, "PLANTED=1\\n"); results.write = "ok"; } catch (e) { results.write = e.code; }
        process.stdout.write(JSON.stringify(results));
      `;
      const outcome = await withFileCommandLock(
        { baseEnv: { GITHUB_OUTPUT: ghOutput } },
        async (targets) => {
          const wrapped = wrapCommandWithBwrapRoBind(
            process.execPath,
            ["-e", attemptScript, ghOutput],
            targets,
          );
          return transport.execute({
            command: wrapped.command,
            args: wrapped.args,
            cwd: tmp,
            env: { PATH: process.env.PATH ?? "" },
            stdinText: "",
          });
        },
      );
      assert.equal(outcome.exitCode, 0);
      const results = JSON.parse(outcome.stdout) as { chmod: string; write: string };
      assert.equal(results.chmod, "EROFS");
      assert.ok(results.write === "EROFS" || results.write === "EACCES", results.write);
      assert.equal(fs.readFileSync(ghOutput, "utf8"), "original=1\n");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test("process transport enforces custom maxOutputBytes up to 256 MiB ceiling and streams onStdoutLine", async () => {
  assert.equal(MAX_OUTPUT_MAX_BYTES, 256 * 1024 * 1024);
  const transport = createProcessTransport();
  const smallCut = await transport.execute({
    command: process.execPath,
    args: ["-e", 'process.stdout.write("x".repeat(2048))'],
    cwd: import.meta.dirname,
    env: {},
    stdinText: "",
    maxOutputBytes: 512,
  });
  assert.equal(smallCut.outputCut, "stdout");
  assert.equal(Buffer.byteLength(smallCut.stdout, "utf8"), 512);

  const seen: string[] = [];
  const pastTheCap = await transport.execute({
    command: process.execPath,
    args: [
      "-e",
      `process.stdout.write("x".repeat(${MAX_STDOUT_LINE_BYTES + 5}) + "\\n\\nlast\\n")`,
    ],
    cwd: import.meta.dirname,
    env: {},
    stdinText: "",
    maxOutputBytes: 512,
    onStdoutLine: (line) => seen.push(line),
  });
  assert.equal(pastTheCap.stdout.length, 512);
  assert.deepEqual(
    seen.map((line) => (line.startsWith("x") ? line.length : line)),
    [MAX_STDOUT_LINE_BYTES, "", "last"],
  );

  const lines: string[] = [];
  const bigAllowed = await transport.execute({
    command: process.execPath,
    args: ["-e", 'process.stdout.write("line-1\\nline-2\\nline-3")'],
    cwd: import.meta.dirname,
    env: {},
    stdinText: "",
    maxOutputBytes: 64 * 1024 * 1024,
    onStdoutLine: (line) => lines.push(line),
  });
  assert.equal(bigAllowed.outputCut, undefined);
  assert.deepEqual(lines, ["line-1", "line-2", "line-3"]);
});

test("standalone handoff-contract exports and resolveAdapterHandoff match contract semantics", () => {
  assert.deepEqual(HANDOFF_REASONS, {
    key: ["credit-stop", "auth"],
    subscription: ["limit-stop", "credit-stop", "auth"],
    fallback: [],
  });
  assert.equal(handoffReason({ leg: "api-key" }, "credit-stop", 400), "credit-stop");
  assert.equal(handoffReason({ leg: "api-key" }, "auth", 401), "auth");
  assert.equal(handoffReason({ leg: "api-key" }, "auth", 402), "auth");
  assert.equal(handoffReason({ leg: "api-key" }, "auth", 403), "");
  assert.equal(handoffReason({ leg: "api-key" }, "rate-limit", 429, { limitStop: true }), "");
  assert.equal(
    handoffReason({ leg: "subscription" }, "rate-limit", 429, {
      fallbackReady: true,
      limitStop: true,
    }),
    "limit-stop",
  );
  assert.equal(
    handoffReason({ leg: "subscription" }, "rate-limit", 429, {
      fallbackReady: true,
      limitStop: false,
    }),
    "",
  );
  assert.equal(
    handoffReason({ leg: "subscription" }, "overloaded", 529, { fallbackReady: true }),
    "",
  );
  assert.equal(
    handoffReason({ leg: "fallback" }, "credit-stop", 400, {
      fallbackReady: true,
      creditStop: true,
    }),
    "",
  );

  assert.deepEqual(
    resolveAdapterHandoff({
      authMode: "metered-api-key",
      credentialKind: "api-key",
      fallbackReady: false,
      failureClass: "credit-stop",
      rawHandoffReason: "credit-stop",
      apiErrorStatus: 400,
    }),
    { handoff: false, handoffReason: "credit-stop" },
  );
  assert.deepEqual(
    resolveAdapterHandoff({
      authMode: "oauth-secret",
      credentialKind: "subscription",
      fallbackReady: true,
      failureClass: "rate-limit",
      rawHandoffReason: "limit-stop",
      apiErrorStatus: undefined,
      limitRejected: false,
    }),
    { handoff: true, handoffReason: "limit-stop" },
  );

  const msgs = linesToMessages('{"type":"system"}\nnot-json\n{"type":"result","is_error":false}\n');
  assert.equal(msgs.length, 2);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "judge-leg-"));
  try {
    const execFile = path.join(tmp, "exec.json");
    fs.writeFileSync(
      execFile,
      JSON.stringify([
        { type: "assistant", error: "billing_error", message: { content: [] } },
        {
          type: "result",
          is_error: true,
          api_error_status: 400,
          usage: { output_tokens: 0 },
          result: "You have reached your specified workspace API usage limits",
        },
      ]),
    );
    const judged = judgeLeg({
      leg: { leg: "api-key" },
      executionFile: execFile,
      exitCode: 1,
      timedOut: false,
    });
    assert.equal(judged.failureClass, "credit-stop");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
