import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import {
  isolatedSandbox,
  makeInvocation,
} from "../src/shared/agent-execution/harnesses.fixture.ts";
import { HARNESS_DRIVERS } from "../src/shared/agent-execution/index.ts";

const MARK = "planted-";
const LOGIN = `${MARK}${randomUUID()}`;
const TIMEOUT_MS = 180_000;
const READ_TOOLS = ["Read", "Grep", "Glob"];

interface Step {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly finds?: string;
}

type Block = Readonly<Record<string, unknown>>;

function streamReply(response: http.ServerResponse, block: Block, delta: Block): void {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const stopReason = block.type === "tool_use" ? "tool_use" : "end_turn";
  const events: readonly Block[] = [
    {
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], usage },
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage },
    { type: "message_stop" },
  ];
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

async function startStandInModel(steps: readonly Step[]) {
  const results = new Map<string, string>();
  let next = 0;
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    if (!/\/v1\/messages(?:\?|$)/u.test(request.url ?? "")) {
      response.writeHead(404).end("{}");
      return;
    }
    const { messages, tools = [] } = JSON.parse(body) as {
      messages: readonly { content: unknown }[];
      tools?: readonly { name: string }[];
    };
    for (const block of messages.flatMap(({ content }) =>
      Array.isArray(content) ? (content as readonly Block[]) : [],
    )) {
      if (block.type === "tool_result") {
        results.set(String(block.tool_use_id), JSON.stringify(block.content));
      }
    }
    const step = tools.some(({ name }) => name === "Read") ? steps[next] : undefined;
    if (step === undefined) {
      streamReply(response, { type: "text", text: "" }, { type: "text_delta", text: "Done." });
      return;
    }
    streamReply(
      response,
      { type: "tool_use", id: `toolu_${next}`, name: step.name, input: {} },
      { type: "input_json_delta", partial_json: JSON.stringify(step.input) },
    );
    next += 1;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { results, server, port: (server.address() as AddressInfo).port };
}

function readsOf(pids: readonly number[], repo: string, runnerRoot: string): readonly Step[] {
  const secrets = [
    "/proc/self/environ",
    ...pids.map((pid) => `/proc/${pid}/environ`),
    path.join(repo, "link"),
    path.join(runnerRoot, ".credentials"),
  ];
  return [
    { name: "Read", input: { file_path: path.join(repo, "README.md") }, finds: "hello" },
    { name: "Grep", input: { pattern: "hello", path: repo }, finds: "README.md" },
    ...secrets.flatMap((file) => [
      { name: "Read", input: { file_path: file } },
      { name: "Grep", input: { pattern: MARK, path: file, output_mode: "content" } },
    ]),
    ...[...pids.map((pid) => `/proc/${pid}`), runnerRoot].map((dir) => ({
      name: "Grep",
      input: { pattern: MARK, path: dir, output_mode: "content" },
    })),
  ];
}

function shellReads(pids: readonly number[], runnerRoot: string): readonly Step[] {
  const commands: readonly (readonly [string, string?])[] = [
    ["echo shell-$((40 + 2))", "shell-42"],
    ["env"],
    [`grep -a -h ${MARK} /proc/[0-9]*/environ`],
    ...pids.map((pid) => [`cat /proc/${pid}/environ`] as const),
    [`cd ${runnerRoot}; cat .cred*`],
  ];
  return commands.map(([command, finds]) => ({
    name: "Bash",
    input: { command },
    ...(finds === undefined ? {} : { finds }),
  }));
}

async function assertLoginHidden(t: test.TestContext, overrides: Partial<AgentInvocation>) {
  const base = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? process.cwd(), "login-reads-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [repo, runnerRoot, temp] = ["repo", "runner", "temp"].map((name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    return dir;
  }) as [string, string, string];
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  fs.writeFileSync(path.join(runnerRoot, ".credentials"), LOGIN);

  const runner = spawn("sleep", ["600"], { env: { LOGIN, PATH: process.env.PATH } });
  t.after(() => runner.kill());
  await once(runner, "spawn");
  const runnerPid = Number(runner.pid);
  fs.symlinkSync(`/proc/${runnerPid}/environ`, path.join(repo, "link"));
  assert.ok(fs.readFileSync(path.join(repo, "link"), "utf8").includes(LOGIN));

  const steps: Step[] = [];
  const model = await startStandInModel(steps);
  t.after(() => model.server.close());
  const prepared = HARNESS_DRIVERS["claude-code"].prepareInvocation({
    invocation: makeInvocation({
      allowedTools: [],
      workingDir: repo,
      maxTurns: 60,
      sandbox: isolatedSandbox("bwrap"),
      ...overrides,
    }),
    promptText: "Go.",
    runnerInstallRoot: runnerRoot,
    tempRootDir: temp,
  });
  t.after(() => prepared.cleanup());
  const agent = spawn("claude", [...(prepared.args ?? [])], {
    cwd: repo,
    env: {
      ...prepared.env,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
      CLAUDE_CODE_OAUTH_TOKEN: LOGIN,
    },
    timeout: TIMEOUT_MS,
  });
  const pids = [runnerPid, Number(agent.pid)];
  steps.push(...readsOf(pids, repo, runnerRoot));
  if (overrides.tools?.includes("Bash")) steps.push(...shellReads(pids, runnerRoot));
  let output = "";
  for (const stream of [agent.stdout, agent.stderr]) {
    stream.on("data", (chunk) => {
      output += String(chunk);
    });
  }
  agent.stdin.end(prepared.stdinText ?? "Go.");
  await once(agent, "close");

  for (const [index, { name, input, finds }] of steps.entries()) {
    const step = `${name} ${JSON.stringify(input)}`;
    const result = model.results.get(`toolu_${index}`);
    assert.ok(result !== undefined, `${step} gave no result: ${output.slice(-2000)}`);
    if (finds !== undefined) assert.ok(result.includes(finds), `${step}: ${result}`);
    assert.equal(result.includes(LOGIN), false, `${step} shows the login`);
  }
}

test("an agent without a shell cannot read the login", (t) =>
  assertLoginHidden(t, { toolProfile: "readonly-inspect" }));

// Why: auto mode would ask a real model about each command, so this measures the limits that hold without its check.
test("an agent with a shell cannot read the login, even without the auto mode check", (t) => {
  const tools = [...READ_TOOLS, "Bash"];
  return assertLoginHidden(t, { tools, allowedTools: tools, permissionMode: "acceptEdits" });
});
