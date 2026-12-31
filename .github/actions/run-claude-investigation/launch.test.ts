import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import expressions from "../../scripts/actions-expression.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { writeInput } from "../build-investigation-input/prepare.ts";

const { evaluate, evaluateTemplate } = expressions;
const { parseWorkflow } = workflowYaml;
const read = (file: string) =>
  parseWorkflow(readFileSync(path.join(import.meta.dirname, file), "utf8"));
const { prepare, investigate, publish } = read("../../workflows/investigate.yml").jobs;

const readOutputs = (text: string): Record<string, string> =>
  Object.fromEntries(
    [...text.matchAll(/^([\w-]+)(?:=(.*)|<<(\S+)\n([\s\S]*?)\n\3)$/gmu)].map((match) => [
      match[1],
      match[2] ?? match[4],
    ]),
  );

function launch<T>(
  input: { sources?: string[]; minutes?: number; model?: string; executable?: string },
  use: (launched: {
    status: number | null;
    stderr: string;
    outputs: Record<string, string>;
    directory: string;
  }) => T,
): T {
  const root = mkdtempSync(path.join(tmpdir(), "launch-investigation-"));
  try {
    const directory = path.join(root, "input");
    writeInput(directory, {
      repository: "owner/name",
      commit: "a".repeat(40),
      issue: { body: "", labels: [] },
      questions: { q1: "Why?" },
      activities: [],
      sources: input.sources ?? [],
      model: input.model ?? "opus",
      effort: "high",
      limits: { turns: 40, minutes: input.minutes ?? 20 },
    });
    const { status, stderr } = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, "launch.ts")],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          INPUT_DIR: directory,
          RUNNER_TEMP: root,
          CLAUDE_CODE: input.executable ?? "/bin/true",
          GITHUB_OUTPUT: path.join(root, "output"),
        },
      },
    );
    const outputs = status === 0 ? readFileSync(path.join(root, "output"), "utf8") : "";
    return use({ status, stderr, directory, outputs: readOutputs(outputs) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the shell stays in the sandbox and never sees a credential", () => {
  launch({ sources: ["web"] }, ({ outputs }) => {
    const { permissions, sandbox } = JSON.parse(outputs.settings ?? "");
    assert.ok(sandbox.enabled && sandbox.failIfUnavailable && !sandbox.allowUnsandboxedCommands);
    assert.ok(permissions.blockReadsOutsideWorkingDirectories);
    assert.ok(permissions.deny.includes("WebFetch(domain:169.254.*.*)"));
    assert.ok(sandbox.network.strictAllowlist);
    assert.ok(sandbox.network.deniedDomains.includes("169.254.169.254"));
    assert.deepEqual(sandbox.credentials.envVars, [
      { name: "ANTHROPIC_API_KEY", mode: "deny" },
      { name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "deny" },
    ]);
  });
});

test("the web is closed for the tools and the shell together", () => {
  const readWeb = (sources: string[]) =>
    launch({ sources }, ({ outputs }) => {
      const { permissions, sandbox } = JSON.parse(outputs.settings ?? "");
      const isWebTool = (tool: string) => tool.startsWith("Web");
      return {
        loaded: /--tools '(.*)'/u
          .exec(outputs.arguments ?? "")?.[1]
          ?.split(",")
          .filter(isWebTool),
        allowed: permissions.allow.filter(isWebTool),
        network: sandbox.network.allowedDomains,
      };
    });
  const tools = ["WebFetch", "WebSearch"];
  assert.deepEqual(readWeb(["web"]), {
    loaded: tools,
    allowed: tools,
    network: ["*"],
  });
  assert.deepEqual(readWeb([]), {
    loaded: [],
    allowed: [],
    network: [],
  });
});

test("the agent gets its model, its limits and the format of the result", () => {
  launch({}, ({ outputs, directory }) => {
    const schema = readFileSync(path.join(directory, "result.schema.json"), "utf8");
    assert.deepEqual((outputs.arguments ?? "").split("\n"), [
      "--strict-mcp-config",
      "--tools 'Agent,Read,Bash,Edit,Write'",
      "--permission-mode 'dontAsk'",
      "--setting-sources 'user'",
      `--add-dir '${directory}'`,
      "--model 'opus'",
      "--effort 'high'",
      "--max-turns '40'",
      `--json-schema '${schema}'`,
    ]);
    assert.match(readFileSync(outputs.executable ?? "", "utf8"), /^exec timeout .* 20m /mu);
  });
});

test("a value that would end the quotes of an argument, or a missing one, is refused", () => {
  launch({ model: "opus' --tools 'Bash" }, ({ stderr }) => assert.match(stderr, /single quote/u));
  launch({ executable: "" }, ({ stderr }) => assert.match(stderr, /CLAUDE_CODE is missing/u));
});

test("the agent is stopped when its minutes are over", () => {
  launch({ minutes: 0.005, executable: "/bin/sleep" }, ({ outputs, directory }) => {
    assert.equal(spawnSync(outputs.executable ?? "", ["20"], { cwd: directory }).status, 124);
  });
});

test("the agent starts with its arguments unchanged and without the token of the job", () => {
  launch({ executable: "/bin/sh" }, ({ outputs, directory }) => {
    const git = (...args: string[]) => spawnSync("git", args, { cwd: directory });
    git("init", "-q");
    git("remote", "add", "origin", "https://x-access-token:ghs_example@github.com/owner/name");
    const { stdout } = spawnSync(
      outputs.executable ?? "",
      ["-c", 'printf "%s\\n" "$1"; env; cat .git/config', "sh", "it's $HOME"],
      {
        cwd: directory,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          OVERRIDE_GITHUB_TOKEN: "ghs_example",
          DEFAULT_WORKFLOW_TOKEN: "ghs_example",
        },
      },
    );
    assert.match(stdout, /^it's \$HOME\n/u);
    assert.match(stdout, /remote "origin"/u);
    assert.doesNotMatch(stdout, /ghs_example/u);
  });
});

test("the action gets exactly the one credential that was chosen, and the prepared launch", () => {
  const { with: agent } = investigate.steps.find(({ uses }: { uses?: string }) =>
    uses?.endsWith("/run-claude-investigation"),
  );
  const secrets = { CLAUDE_CODE_OAUTH_TOKEN: "subscription", CLAUDE_API_KEY: "api-key" };
  for (const credential of ["subscription", "api-key"]) {
    const context = { needs: { prepare: { outputs: { credential } } }, secrets };
    const passed = ["claude-code-oauth-token", "anthropic-api-key"].map((name) =>
      evaluateTemplate(agent[name], context),
    );
    assert.deepEqual(passed.filter(Boolean), [credential]);
  }
  const { with: action } = read("action.yml").runs.steps.find(
    ({ id }: { id?: string }) => id === "agent",
  );
  const outputs = { prompt: "P", settings: "S", arguments: "A", executable: "E" };
  const passed = ["prompt", "settings", "claude_args", "path_to_claude_code_executable"].map(
    (name) => evaluateTemplate(action[name], { steps: { launch: { outputs } } }),
  );
  assert.deepEqual(passed, ["P", "S", "A", "E"]);
});

test("a repository that is not public counts as private", () => {
  const { with: input } = prepare.steps.find(({ id }: { id?: string }) => id === "prepare");
  const isPublic = (visibility?: string) =>
    evaluateTemplate(input["is-public"], { github: { event: { repository: { visibility } } } });
  assert.deepEqual(["public", "internal", "private", undefined].map(isPublic), [
    "true",
    "false",
    "false",
    "false",
  ]);
});

test("the job of the agent can only read, and starts only when there is something to do", () => {
  assert.deepEqual(investigate.permissions, { contents: "read" });
  const starts = (start: string) =>
    evaluate(investigate.if, { needs: { prepare: { outputs: { start } } } });
  assert.ok(starts("true") && !starts("false") && !starts(""));
});

test("every run that began is reported, however the agent ended", () => {
  const reports = (result: string) => evaluate(publish.if, { needs: { prepare: { result } } });
  assert.ok(["success", "failure", "cancelled"].every(reports) && !reports("skipped"));
  assert.match(publish.if, /always\(\)/u);
  const { with: report } = publish.steps.at(-1);
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    const needs = { prepare: { outputs: { start: "true", reason: "" } }, investigate: { result } };
    assert.equal(evaluateTemplate(report["agent-result"], { needs }), result);
    assert.equal(evaluateTemplate(report.started, { needs }), "true");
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
