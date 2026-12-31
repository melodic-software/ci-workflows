import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import {
  isolatedSandbox,
  makeInvocation,
} from "../src/shared/agent-execution/harnesses.fixture.ts";
import { HARNESS_DRIVERS } from "../src/shared/agent-execution/index.ts";
import { startStandInModel, toolResultsIn } from "./stand-in-model.ts";

const MARK = "planted-";
const LOGIN = `${MARK}${randomUUID()}`;
const TIMEOUT_MS = 180_000;
const READ_TOOLS = ["Read", "Grep", "Glob"];

interface Step {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly finds?: string;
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
  const results = new Map<string, string>();
  let next = 0;
  const model = await startStandInModel((request) => {
    for (const [id, result] of toolResultsIn(request)) results.set(id, result);
    const step = request.tools?.some(({ name }) => name === "Read") ? steps[next] : undefined;
    if (step === undefined) return undefined;
    next += 1;
    return { id: `toolu_${next - 1}`, name: step.name, input: step.input };
  });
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
      ANTHROPIC_BASE_URL: model.url,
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
    const result = results.get(`toolu_${index}`);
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
