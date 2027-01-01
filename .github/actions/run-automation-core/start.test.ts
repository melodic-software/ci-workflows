import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import workflowSteps from "../../scripts/workflow-steps.cjs";
import workflowYaml from "../../scripts/workflow-yaml.cjs";
import { executeCommandAsync } from "./cli.ts";
import { COMMAND_MODULE_SPECS } from "./command-modules.ts";
import {
  COMPILE_CACHE_FOLDER,
  createCleanRunnerTree,
  makeTemporaryDirectory,
} from "./test-helpers.ts";
import "#scripts/use-text-rules-fixture.cjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const COMMANDS = Object.keys(COMMAND_MODULE_SPECS);
const SEPARATE_COMMANDS = COMMANDS.filter(
  (name) => COMMAND_MODULE_SPECS[name]?.runsAgent || COMMAND_MODULE_SPECS[name]?.needsPackages,
);
const INPUTS_OF_COMMANDS_THAT_REFUSE_AN_EMPTY_PAYLOAD: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  "resolve-prompt": {
    AUTOMATION_PROMPT_FILE: "packages/automation-core/src/capabilities/work-triage/work-triage.md",
  },
  "render-triage-comment": {
    AUTOMATION_PAYLOAD_JSON: '{"outcome":"ready","nextAction":"explore"}',
  },
  "evaluate-work-triage-dedup": { AUTOMATION_PAYLOAD_JSON: '{"linkedPullRequestNumbers":[]}' },
  "build-triage-investigation-handoff": { AUTOMATION_PAYLOAD_JSON: '{"nextAction":"research"}' },
};

const cleanRoot = createCleanRunnerTree(makeTemporaryDirectory("start-clean-tree-"));
const sharedCompileCache = makeTemporaryDirectory("start-shared-compile-cache-");

interface Start {
  readonly exitCode: number;
  readonly stderr: string;
  readonly runnerTemp: string;
}

function startCommand(command: string, env: Readonly<Record<string, string>> = {}): Promise<Start> {
  const runnerTemp = makeTemporaryDirectory("start-runner-temp-");
  const binDir = path.join(runnerTemp, "bin");
  mkdirSync(binDir);
  writeFileSync(
    path.join(binDir, "npm"),
    "#!/usr/bin/env bash\necho 'npm ran' >&2\nenv >&2\nexit 9\n",
    { mode: 0o755 },
  );
  return new Promise((resolve) => {
    execFile(
      "bash",
      [path.join(cleanRoot, ".github/actions/run-automation-core/run-cli.sh")],
      {
        cwd: cleanRoot,
        env: {
          PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
          HOME: runnerTemp,
          STANDARDS_DIR: process.env.STANDARDS_DIR,
          RUNNER_TEMP: runnerTemp,
          GITHUB_WORKSPACE: cleanRoot,
          GITHUB_OUTPUT: path.join(runnerTemp, "output.txt"),
          GITHUB_STEP_SUMMARY: path.join(runnerTemp, "summary.md"),
          AUTOMATION_COMMAND: command,
          AUTOMATION_PAYLOAD_JSON: "{}",
          ...env,
        },
      },
      (error, _stdout, stderr) =>
        resolve({ exitCode: error ? Number(error.code) : 0, stderr, runnerTemp }),
    );
  });
}

test("each command without needsPackages runs where no npm package is installed", {
  concurrency: 4,
}, async (t) => {
  assert.equal(existsSync(path.join(cleanRoot, "node_modules")), false);
  await Promise.all(
    COMMANDS.filter((name) => !COMMAND_MODULE_SPECS[name]?.needsPackages).map((name) =>
      t.test(name, async () => {
        const run = await startCommand(name, {
          NODE_COMPILE_CACHE: sharedCompileCache,
          ...INPUTS_OF_COMMANDS_THAT_REFUSE_AN_EMPTY_PAYLOAD[name],
        });
        assert.equal(run.exitCode, 0, run.stderr);
        assert.doesNotMatch(run.stderr, /npm ran|Cannot find (?:package|module)/u);
      }),
    ),
  );
});

test("a command with needsPackages installs them before it starts", async () => {
  const run = await startCommand("invoke-agent-adapter");
  assert.notEqual(run.exitCode, 0);
  assert.match(run.stderr, /npm ran/u);
});

test("the installation of packages sees no credential of the step", async () => {
  const run = await startCommand("invoke-agent-adapter", {
    AGENT_CREDENTIAL: "planted-credential",
    SOME_NEW_SECRET: "planted-credential",
    HTTPS_PROXY: "http://proxy.example:8080",
    NODE_DISABLE_COMPILE_CACHE: "1",
  });
  assert.match(run.stderr, /HTTPS_PROXY=http:\/\/proxy\.example:8080/u);
  assert.match(run.stderr, /^NODE_DISABLE_COMPILE_CACHE=1$/mu);
  assert.doesNotMatch(run.stderr, /planted-credential/u);
});

test("a command keeps compiled code in RUNNER_TEMP, unless the job turns the cache off", async () => {
  const [kept, off] = await Promise.all([
    startCommand("derive-trace-context"),
    startCommand("derive-trace-context", { NODE_DISABLE_COMPILE_CACHE: "1" }),
  ]);
  assert.equal(kept.exitCode, 0, kept.stderr);
  assert.ok(readdirSync(path.join(kept.runnerTemp, COMPILE_CACHE_FOLDER)).length > 0);
  assert.equal(off.exitCode, 0, off.stderr);
  assert.equal(existsSync(path.join(off.runnerTemp, COMPILE_CACHE_FOLDER)), false);
});

test("a batch refuses a command that runs an agent or needs packages, before it runs any step", async () => {
  assert.ok(SEPARATE_COMMANDS.length > 0);
  for (const command of SEPARATE_COMMANDS) {
    await assert.rejects(
      executeCommandAsync({
        command: "batch",
        workspaceDir: REPO_ROOT,
        payload: [
          { id: "first", command: "unknown-command" },
          { id: "separate", command },
        ],
      }),
      /batch cannot run .+: give it a workflow step of its own/u,
    );
  }
});

const readSteps = (steps: unknown): readonly { with?: { command?: string } }[] =>
  workflowSteps.flattenSteps(steps);
const runsAgent = (steps: unknown) =>
  readSteps(steps).some((step) => SEPARATE_COMMANDS.includes(step.with?.command ?? ""));
const readYaml = (file: string) =>
  workflowYaml.parseWorkflowDocument(readFileSync(path.join(REPO_ROOT, file), "utf8"));

test("each job that runs an agent turns the compile cache off for all its steps", () => {
  const actions = globSync(".github/actions/**/action.yml", { cwd: REPO_ROOT });
  assert.deepEqual(
    actions.filter((file) => runsAgent(readYaml(file).runs?.steps)),
    [],
    "An action hides the agent from this test: run the agent in a workflow job.",
  );
  const agentJobs = globSync(".github/workflows/*.yml", { cwd: REPO_ROOT }).flatMap((file) =>
    Object.entries<{ steps?: unknown; env?: Record<string, unknown> }>(readYaml(file).jobs ?? {})
      .filter(([, job]) => runsAgent(job.steps))
      .map(([id, job]) => [`${path.basename(file)}#${id}`, job.env?.NODE_DISABLE_COMPILE_CACHE]),
  );
  assert.deepEqual(agentJobs, [["_execute-agent.yml#run-agent", "1"]]);
});
