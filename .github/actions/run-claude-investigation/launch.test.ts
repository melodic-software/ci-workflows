import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import expressions from "../../scripts/actions-expression.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { buildArguments, buildSettings, selectTools, writeLimitedProgram } from "./launch.ts";

const ALL = ["codebase-exploration", "research", "proof-of-concept", "reproduction", "diagnosis"];
const WEB_TOOLS = ["WebFetch", "WebSearch"];
const { evaluateTemplate } = expressions;
const { parseWorkflow } = workflowYaml;
const read = (file: string) =>
  parseWorkflow(readFileSync(path.join(import.meta.dirname, file), "utf8"));

test("without the web, the agent has no web tool and its shell has no network", () => {
  const tools = selectTools({ activities: ALL, sources: [] });
  const { permissions, sandbox } = buildSettings(tools, []);
  assert.deepEqual(
    [...tools, ...permissions.allow].filter((tool) => WEB_TOOLS.includes(tool)),
    [],
  );
  assert.deepEqual(permissions.deny, ["Agent(web-fetch)"]);
  assert.deepEqual(sandbox.network, { allowedDomains: [], strictAllowlist: true });
});

test("a switched-off activity takes the tools away that only it needs", () => {
  const withoutResearch = selectTools({
    activities: ALL.filter((name) => name !== "research"),
    sources: ["web"],
  });
  assert.deepEqual(
    withoutResearch.filter((tool) => WEB_TOOLS.includes(tool)),
    [],
  );
  assert.deepEqual(selectTools({ activities: ["research"], sources: ["web"] }), [
    "Agent",
    "Read",
    ...WEB_TOOLS,
  ]);
});

test("the shell never leaves the sandbox, and never asks a question that nobody can answer", () => {
  const { sandbox } = buildSettings(["Bash"], ["web"]);
  assert.ok(sandbox.enabled && sandbox.failIfUnavailable && !sandbox.allowUnsandboxedCommands);
  assert.ok(sandbox.autoAllowBashIfSandboxed);
});

test("a value that would end the quotes of an argument is refused", () => {
  const params = { directory: "/in", tools: [], schema: "{}", effort: "high", turns: 1 };
  assert.throws(() => buildArguments({ ...params, model: "opus' --tools 'Bash" }), /single quote/u);
});

test("the action gets exactly the one login that was chosen", () => {
  const agent = read("../../workflows/investigate.yml").jobs.investigate.steps.find(
    ({ uses }: { uses?: string }) => uses?.endsWith("/run-claude-investigation"),
  ).with;
  const secrets = { CLAUDE_CODE_OAUTH_TOKEN: "subscription", CLAUDE_API_KEY: "api-key" };
  for (const login of ["subscription", "api-key"]) {
    const context = { needs: { prepare: { outputs: { login } } }, secrets };
    const passed = ["claude-code-oauth-token", "anthropic-api-key"].map((name) =>
      evaluateTemplate(agent[name], context),
    );
    assert.deepEqual(passed.filter(Boolean), [login]);
  }
});

test("the agent is stopped when its minutes are over, and gets its arguments unchanged", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "limited-program-"));
  try {
    const run = (program: string, ...args: string[]) => {
      const file = path.join(directory, "limited", "claude");
      writeLimitedProgram(file, program, "0.2s");
      return spawnSync(file, args, { encoding: "utf8" });
    };
    assert.equal(run("/bin/echo", "it's", "$HOME").stdout, "it's $HOME\n");
    assert.equal(run("/bin/sleep", "20").status, 124);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function saveResult(messages: string | undefined) {
  const directory = mkdtempSync(path.join(tmpdir(), "save-result-"));
  try {
    const file = path.join(directory, "messages.json");
    if (messages !== undefined) writeFileSync(file, messages);
    const script = read("action.yml").runs.steps.at(-1).run;
    const { status } = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      env: {
        PATH: process.env.PATH,
        MESSAGES: messages === undefined ? "" : file,
        OUTPUT_DIR: directory,
      },
    });
    return status === 0
      ? JSON.parse(readFileSync(path.join(directory, "result.json"), "utf8"))
      : "failed";
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the job fails when the action skipped itself or its last message has no result", () => {
  const result = (output: object) => ({ type: "result", ...output });
  assert.equal(saveResult(undefined), "failed");
  assert.equal(saveResult("[]"), "failed");
  assert.equal(
    saveResult(JSON.stringify([result({ structured_output: { q1: 1 } }), result({})])),
    "failed",
  );
  assert.deepEqual(saveResult(JSON.stringify([result({ structured_output: { q1: 1 } })])), {
    q1: 1,
  });
});
