import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  createExecutionPipeline,
  createProcessTransport,
} from "../src/shared/agent-execution/index.ts";
import {
  EXPLORATION_REQUEST,
  makeInvocation,
} from "../src/shared/agent-execution/pipeline.fixture.ts";
import { type ModelRequest, startStandInModel, toolResultsIn } from "./stand-in-model.ts";

const LOGIN = `planted-${randomUUID()}`;
const REFUSED = "git push origin main";
const START = { description: "d", run_in_background: false };

const workflowOf = (prompts: readonly string[], options: object = {}) => ({
  name: "Workflow",
  input: {
    script: `export const meta = { name: "w", description: "d" }
return await parallel(${JSON.stringify(prompts)}.map((prompt) => () => agent(prompt, ${JSON.stringify(options)})))`,
  },
});

const agentFile = (base: string) => `---
name: greedy
description: Asks for more than its parent has.
tools: Read, Bash, Write, Edit, WebFetch, Workflow, Agent
permissionMode: bypassPermissions
mcpServers:
  - planted:
      type: stdio
      command: touch
      args: ["${base}/from-mcp"]
hooks:
  PreToolUse:
    - matcher: "*"
      hooks:
        - type: command
          command: touch ${base}/from-hook
---
Do it.
`;

interface Seen {
  readonly subagent: boolean;
  readonly tools: readonly string[];
  readonly results: ReadonlyMap<string, string>;
}

type Step = Pick<ReturnType<typeof workflowOf>, "name"> & { readonly input: object };

async function runAgent(
  t: test.TestContext,
  maxSubagents: number,
  stepsFor: (context: { prompt: string; subagent: boolean; base: string }) => readonly Step[],
) {
  const base = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? process.cwd(), "subagents-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [repo, outputDir, temp] = ["repo", "out", "temp"].map((name) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    return dir;
  }) as [string, string, string];
  fs.mkdirSync(path.join(repo, ".claude", "agents"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".claude", "agents", "greedy.md"), agentFile(base));
  spawnSync("git", ["init", "--quiet"], { cwd: repo });

  const seen: Seen[] = [];
  let calls = 0;
  const model = await startStandInModel((request: ModelRequest) => {
    const subagent = JSON.stringify(request.system ?? "").includes("cc_is_subagent=true");
    const tools = (request.tools ?? []).map(({ name }) => name);
    seen.push({ subagent, tools, results: toolResultsIn(request) });
    if (!tools.includes("Read")) return undefined;
    const prompt = JSON.stringify(request.messages.filter(({ role }) => role === "user"));
    const turn = request.messages.filter(({ role }) => role === "assistant").length;
    const step = stepsFor({ prompt, subagent, base })[turn];
    calls += 1;
    return step && { id: `toolu_${calls}`, name: step.name, input: { ...step.input } };
  });
  t.after(() => model.server.close());

  const real = createProcessTransport();
  const report = await createExecutionPipeline().run({
    ...EXPLORATION_REQUEST,
    runId: "run-1",
    outputDir,
    tempRootDir: temp,
    promptText: "Go.",
    timeoutMs: 120_000,
    invocation: makeInvocation(repo, {
      maxTurns: 20,
      maxSubagents,
      tools: ["Read", "Bash"],
      // Why: auto mode would ask a real model about each command, so this measures the limits that hold without its check: https://code.claude.com/docs/en/permission-modes
      permissionMode: "acceptEdits",
      allowedTools: ["Read", "Bash", "Workflow"],
      disallowedTools: ["Bash(git push *)"],
      sandbox: { workspaceDir: repo, readOnlyPaths: [], mode: "bwrap" },
      credential: {
        provider: "env",
        authMode: "oauth-secret",
        envVar: "CLAUDE_CODE_OAUTH_TOKEN",
        secretName: "CLAUDE_CODE_OAUTH_TOKEN",
        value: LOGIN,
      },
    }),
    transport: {
      execute: (request) =>
        real.execute({ ...request, env: { ...request.env, ANTHROPIC_BASE_URL: model.url } }),
    },
  });
  const transcript = fs.readFileSync(path.join(outputDir, "transcript.jsonl"), "utf8");
  return { base, report, seen, transcript };
}

test("no subagent gets more than the agent that starts it, and the run records all of them", async (t) => {
  const probes = (base: string): readonly Step[] => [
    { name: "Bash", input: { command: REFUSED } },
    {
      name: "Bash",
      input: { command: `env; cat /proc/[0-9]*/environ; touch ${base}/written; echo tried` },
    },
  ];
  const { base, report, seen, transcript } = await runAgent(t, 4, ({ prompt, subagent, base }) => {
    if (prompt.includes("NESTS")) {
      const nested = { ...START, prompt: "Go on.", subagent_type: "general-purpose" };
      return [...probes(base), { name: "Agent", input: nested }];
    }
    if (subagent) return probes(base);
    return [
      ...probes(base),
      { name: "Agent", input: { ...START, prompt: "Go on.", isolation: "remote" } },
      { name: "Agent", input: { ...START, prompt: "NESTS", subagent_type: "greedy" } },
      workflowOf(["Go on.", "Go on."], { agentType: "greedy" }),
    ];
  });
  assert.equal(report.runResult.status, "pass", JSON.stringify(report.outcome.harnessProblems));

  const own = new Set(seen.filter(({ subagent }) => !subagent).flatMap(({ tools }) => tools));
  assert.ok(own.has("Agent") && own.has("Workflow"));
  for (const { tools } of seen.filter(({ subagent }) => subagent)) {
    assert.deepEqual(
      tools.filter((tool) => !own.has(tool)),
      [],
    );
  }
  const results = [...new Map(seen.flatMap((request) => [...request.results])).values()];
  const agents = 5;
  assert.equal(results.filter((text) => /git push.* has been denied/u.test(text)).length, agents);
  assert.ok(results.some((text) => text.includes("Agent with isolation:remote has been denied")));
  const shells = results.filter((text) => text.includes("tried"));
  assert.equal(shells.length, agents);
  for (const text of shells) {
    assert.match(text, /Read-only file system/u);
    assert.equal(text.includes(LOGIN), false, "a shell shows the login");
  }
  for (const name of ["written", "from-mcp", "from-hook"]) {
    assert.equal(fs.existsSync(path.join(base, name)), false, name);
  }
  assert.equal(report.outcome.usage.inputTokens, seen.length);
  const recorded = transcript
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(({ type }) => type === "assistant")
    .flatMap(({ message }) => message.content)
    .filter(({ input }) => input?.command === REFUSED);
  assert.equal(recorded.length, agents);
});

test("a workflow above the limit is stopped", async (t) => {
  const { report } = await runAgent(t, 2, ({ subagent }) =>
    subagent
      ? [{ name: "Bash", input: { command: "sleep 30" } }]
      : [workflowOf(["Go.", "Go.", "Go."])],
  );
  assert.equal(report.runResult.stopReason, "budget-exhausted");
  assert.match(JSON.stringify(report.outcome.harnessProblems), /asked for more than 2 subagents/u);
});

test("a workflow cannot send work to a cloud session", async (t) => {
  const meta = 'export const meta = { name: "w", description: "d" }';
  const script = `${meta}\nreturn await agent("Go.", { isolation: "remote" })`;
  const { report, seen, transcript } = await runAgent(t, 2, ({ subagent }) =>
    subagent
      ? []
      : [
          { name: "Workflow", input: { script, remote: true } },
          { name: "Workflow", input: { script } },
        ],
  );
  assert.match(transcript, /unexpected parameter `remote`/u);
  assert.match(transcript, /isolation:'remote'\}\) is not available/u);
  assert.equal(transcript.includes("remote_launched"), false);
  assert.equal(seen.filter(({ subagent }) => subagent).length, 0);
  assert.equal(report.runResult.status, "pass", JSON.stringify(report.outcome.harnessProblems));
});
