import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { findOutsideReads, invokeAdapter } from "./invoke.mjs";
import { createJudgeWorkspace, judgeFindings } from "./judge.mjs";
import { ALL_LANES, laneSettings } from "./lanes.mjs";

const FAKE_ADAPTER = path.join(import.meta.dirname, "fake-adapter.mjs");
const SETTINGS = laneSettings("code-review", "ci-workflows");

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "live-invoke-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function invokeFake(t, reply, { pathWith, seen, ...options } = {}) {
  const dir = tempDir(t);
  const planFile = path.join(dir, "plan.json");
  fs.writeFileSync(planFile, JSON.stringify({ "code-review": [reply] }));
  return invokeAdapter({
    settings: SETTINGS,
    partition: { workingDir: dir },
    outputDir: path.join(dir, "out"),
    env: {
      FAKE_ADAPTER_PLAN: planFile,
      ...(pathWith && { PATH: `${pathWith}:${process.env.PATH}`, SEEN: seen }),
    },
    cliPath: FAKE_ADAPTER,
    ...options,
  });
}

test("a successful call returns every documented output", async (t) => {
  const output = { verdict: "pass", summary: "two\nlines" };
  const result = await invokeFake(t, { output, models: "model-a,model-b" });
  assert.equal(result.outcome, "success");
  assert.equal(result.failureClass, "");
  assert.equal(result.stopReason, "completed");
  assert.deepEqual(result.modelsUsed, ["model-a", "model-b"]);
  assert.equal(result.usage.inputTokens, 10);
  assert.equal(result.turnsUsed, 2);
  assert.deepEqual(result.structuredOutput, output);
  assert.ok(fs.existsSync(result.transcriptPath));
  assert.ok(result.durationMs > 0);
});

test("failure classes come from both the class and the stop reason", async (t) => {
  for (const [reply, expected] of [
    [{ failureClass: "timeout" }, "timeout"],
    [{ failureClass: "schema-invalid" }, "schema-invalid"],
    [{ failureClass: "schema-invalid", stopReason: "rate-limited" }, "rate-limit"],
    [{ failureClass: "schema-invalid", stopReason: "budget-exhausted" }, "credit-stop"],
    [{}, "review-unposted"],
    [{ crash: true }, "adapter-crashed"],
  ]) {
    const result = await invokeFake(t, reply);
    assert.equal(result.failureClass, expected, JSON.stringify(reply));
  }
});

test("an agent that runs commands gets its own /tmp, so it sees no file of another agent", async (t) => {
  const dir = tempDir(t);
  const [bin, seen, caseDir] = ["bin", "seen", "case"].map((name) => path.join(dir, name));
  fs.mkdirSync(bin);
  const program = `#!/bin/bash\nprintf '%s\\n' "$@" >"$SEEN"\nwhile [[ $1 != -- ]]; do shift; done\nshift\nexec "$@"\n`;
  fs.writeFileSync(path.join(bin, "bwrap"), program, { mode: 0o755 });
  const result = await invokeFake(
    t,
    { output: {} },
    {
      partition: {
        workingDir: path.join(caseDir, "01"),
        env: { RUNNER_TEMP: path.join(caseDir, "temp") },
      },
      pathWith: bin,
      seen,
    },
  );
  assert.equal(result.outcome, "success");
  const args = fs.readFileSync(seen, "utf8").split("\n");
  assert.equal(args[args.indexOf("/tmp") - 1], path.join(caseDir, "temp/tmp"));
  assert.equal(args.includes(caseDir), caseDir.startsWith("/tmp/"));
});

test("a run without a turn names no model", async (t) => {
  const result = await invokeFake(t, { failureClass: "no-credential", turns: 0, models: "best" });
  assert.deepEqual(result.modelsUsed, []);
});

test("a stop kills the running adapter and refuses the next one", async (t) => {
  const signal = AbortSignal.timeout(300);
  const started = Date.now();
  const running = await invokeFake(t, { hang: true }, { signal });
  assert.equal(running.failureClass, "stopped");
  assert.ok(Date.now() - started < 30_000);
  const next = await invokeFake(t, { output: {} }, { signal });
  assert.equal(next.failureClass, "stopped");
});

const use = (id, name, input) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const answer = (id, isError) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError }] },
});

function outsideReadsOf(t, calls) {
  const dir = tempDir(t);
  const checkout = path.join(dir, "checkout");
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, "a.js"), "");
  fs.symlinkSync(dir, path.join(checkout, "link"));
  const transcript = path.join(dir, "transcript.jsonl");
  const lines = calls(checkout).flatMap(([name, input, isError], id) => [
    use(id, name, input),
    answer(id, isError),
  ]);
  const text = ["cut {", ...lines.map((line) => JSON.stringify(line))];
  fs.writeFileSync(transcript, text.join("\n"));
  return findOutsideReads(transcript, checkout).map(({ tool, succeeded }) => [tool, succeeded]);
}

test("reads outside the checkout are found, refused ones apart", (t) => {
  const found = outsideReadsOf(t, () => [
    ["Read", { file_path: "/etc/hostname" }, false],
    ["Read", { file_path: "../transcript.jsonl" }, true],
    ["Grep", { pattern: "x", path: "~/notes" }, true],
    ["Glob", { pattern: "/var/**/*.md" }, false],
    ["Read", { file_path: "link/transcript.jsonl" }, false],
  ]);
  assert.deepEqual(found, [
    ["Read", true],
    ["Read", false],
    ["Grep", false],
    ["Glob", true],
    ["Read", true],
  ]);
});

test("reads of the checkout and of the harness's stored results are fine", (t) => {
  const stored = "/tmp/automation-harness-AbC123/home/.claude/projects/p/s/tool-results/1.txt";
  const found = outsideReadsOf(t, (checkout) => [
    ["Read", { file_path: path.join(checkout, "a.js") }, false],
    ["Read", { file_path: "missing/b.js" }, true],
    ["Grep", { pattern: "/etc/.*" }, false],
    ["Glob", { pattern: "**/*.js", path: checkout }, false],
    ["Read", { file_path: stored }, false],
    ["StructuredOutput", { path: "/etc/hostname" }, false],
  ]);
  assert.deepEqual(found, []);
});

test("a Glob pattern is relative to the folder the call names", (t) => {
  for (const [pattern, expected] of [
    ["../tests/**/*.ts", []],
    ["../../other/*.ts", [["Glob", true]]],
    ["/etc/*.conf", [["Glob", true]]],
  ]) {
    const found = outsideReadsOf(t, () => [["Glob", { path: "src", pattern }, false]]);
    assert.deepEqual(found, expected, pattern);
  }
});

const JUDGE_REPLY = { matches: [{ index: 0, sameDefect: true, reason: "same fault" }] };

function adapterWithFakeClaude(t, reply = JUDGE_REPLY) {
  const dir = tempDir(t);
  const bin = path.join(dir, "bin");
  const seenFile = path.join(dir, "seen.json");
  fs.mkdirSync(bin);
  const events = [
    { type: "assistant", message: { id: "m", model: "model-a", content: [] } },
    {
      type: "result",
      subtype: "success",
      usage: { input_tokens: 3, output_tokens: 4 },
      structured_output: reply,
    },
  ];
  const program = `#!${process.execPath}
const fs = require("node:fs");
const seen = { args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8") };
fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(seen));
for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
`;
  fs.writeFileSync(path.join(bin, "claude"), program, { mode: 0o755 });
  const judge = (token) =>
    judgeFindings({
      defect: { path: "a.js", lineStart: 1, lineEnd: 2, summary: "one" },
      findings: [{ path: "a.js", line: 1, message: "found it" }],
      workingDir: createJudgeWorkspace(dir),
      promptPath: path.join(dir, "prompt.md"),
      invoke: (request) =>
        invokeAdapter({
          ...request,
          outputDir: path.join(dir, "out"),
          env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, ...token },
        }),
    });
  return { judge, seen: () => JSON.parse(fs.readFileSync(seenFile, "utf8")) };
}

test("the production adapter stops at the credential when there is none", async (t) => {
  const { judge } = adapterWithFakeClaude(t);
  assert.equal((await judge({})).failureClass, "no-credential");
});

test("the production adapter accepts the judge's stage, prompt and schema", async (t) => {
  const { judge, seen } = adapterWithFakeClaude(t);
  const verdict = await judge({ CLAUDE_CODE_OAUTH_TOKEN: "not-a-real-token" });
  assert.equal(verdict.failureClass, "");
  assert.deepEqual(verdict.matches, JUDGE_REPLY.matches);
  assert.deepEqual(verdict.modelsUsed, ["model-a"]);
  assert.equal(verdict.usage.outputTokens, 4);
  const { args, stdin } = seen();
  const readFlag = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(readFlag("--tools"), "");
  assert.match(readFlag("--json-schema"), /sameDefect/u);
  assert.match(stdin, /# Defect Match Judge[\s\S]*"message": "found it"/u);
});

test("the production adapter refuses an answer that breaks the judge's schema", async (t) => {
  const { judge } = adapterWithFakeClaude(t, {
    matches: [{ index: 0, sameDefect: "yes", reason: "r" }],
  });
  const verdict = await judge({ CLAUDE_CODE_OAUTH_TOKEN: "not-a-real-token" });
  assert.equal(verdict.failureClass, "schema-invalid");
});

test("the production adapter takes each lane's settings up to the credential", async (t) => {
  const dir = tempDir(t);
  execFileSync("git", ["init", "--quiet", dir]);
  for (const lane of ALL_LANES) {
    const settings = laneSettings(lane, "ci-workflows");
    const { failureClass } = await invokeAdapter({
      settings,
      partition: { workingDir: dir },
      outputDir: path.join(dir, lane),
      env: { PATH: process.env.PATH },
    });
    assert.equal(failureClass, "no-credential", lane);
  }
});
