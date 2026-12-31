import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { HARNESS_DRIVERS } from "#automation-core/agent-execution";
import actionsExpression from "#scripts/actions-expression.cjs";
import gitFixtures from "#scripts/git-fixtures.cjs";
import temporaryDirectories from "#scripts/temporary-directories.cjs";
import workflowYaml from "#scripts/workflow-yaml";

const { commitFiles, git, writeFiles } = gitFixtures;

const FILES_IN_NEW_FOLDERS = {
  ".claude/skills/x/SKILL.md": "text\n",
  ".claude/skills/x/empty.txt": "",
  ".idea/.gitkeep": "",
  ".vscode/settings.json": '{"a":1}\n',
};
const FILES_AT_PROTECTED_NAMES = {
  ".bashrc": "alias a=b\n",
  ".gitmodules": '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n',
  ".mcp.json": '{"mcpServers":{}}\n',
};
const LEFT_BY_A_KILLED_SANDBOX = { ".claude/agents": "", ".zshrc": "" };

function startAgent(stage) {
  const root = temporaryDirectories.makeTemporaryDirectory("protected-paths-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet");
  const baseSha = commitFiles(repo, { "package.json": "{}\n" });
  const exclude = path.join(repo, ".git", "info", "exclude");
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.writeFileSync(exclude, "/own-entry\n");
  const { prepareCheckout } = HARNESS_DRIVERS["claude-code"].prepareInvocation({
    promptText: "Work.",
    tempRootDir: root,
    allowedEffects: ["workspace-write"],
    invocation: {
      promptPath: "prompt.md",
      workingDir: repo,
      stage,
      model: "claude-opus",
      maxTurns: 1,
      tools: ["Bash", "Write"],
      allowedTools: ["Bash", "Write"],
      permissionMode: "auto",
      sandbox: { workspaceDir: repo, readOnlyPaths: [], mode: "bwrap" },
      credential: {
        provider: "env",
        authMode: "oauth-secret",
        envVar: "CLAUDE_CODE_OAUTH_TOKEN",
        secretName: "CLAUDE_CODE_OAUTH_TOKEN",
        value: "test-value",
      },
    },
  });
  const restoreCheckout = prepareCheckout();
  const readExclude = () => fs.readFileSync(exclude, "utf8");
  return { root, repo, baseSha, restoreCheckout, readExclude };
}

function listExportedFiles({ root, repo, baseSha }, stage) {
  const output = path.join(root, "github-output");
  const run = spawnSync("bash", [path.join(import.meta.dirname, "agent-stage-export-patch.sh")], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      STAGE: stage,
      LEG_ID: "primary",
      RUN_ATTEMPT: "1",
      BASE_SHA: baseSha,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: output,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const patchFile = /^artifact-path=(.+)$/mu.exec(fs.readFileSync(output, "utf8"))[1];
  const patch = fs.readFileSync(patchFile, "utf8");
  return [...patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gmu)].map(([, name]) => name);
}

for (const stage of ["work-implementation", "ad-hoc-draft"]) {
  test(`${stage}: a new file at or below a protected path reaches the patch, a placeholder does not`, () => {
    const agent = startAgent(stage);
    const created = { ...FILES_IN_NEW_FOLDERS, ...FILES_AT_PROTECTED_NAMES, "src/a.js": "1;\n" };
    writeFiles(agent.repo, { ...created, ...LEFT_BY_A_KILLED_SANDBOX });
    agent.restoreCheckout();
    assert.deepEqual(new Set(listExportedFiles(agent, stage)), new Set(Object.keys(created)));
    assert.equal(agent.readExclude(), "/own-entry\n");
  });
}

test("while the agent runs, git add -A takes the files in new folders and no placeholder", () => {
  const agent = startAgent("work-implementation");
  writeFiles(agent.repo, { ...FILES_IN_NEW_FOLDERS, ...LEFT_BY_A_KILLED_SANDBOX });
  git(agent.repo, "add", "--all");
  const staged = git(agent.repo, "diff", "--cached", "--name-only").split("\n");
  assert.deepEqual(staged, Object.keys(FILES_IN_NEW_FOLDERS));
});

function readExportCondition() {
  const workflow = fs.readFileSync(
    path.join(import.meta.dirname, "../workflows/_execute-agent.yml"),
    "utf8",
  );
  const { steps } = workflowYaml.parseWorkflow(workflow).jobs["run-agent"];
  return steps.find(({ id }) => id === "export-patch").if;
}

test("a run that ends before the cleanup exports no patch", () => {
  assert.ok(readExportCondition().startsWith("${{ !cancelled() &&"));
});

test("only a draft keeps the change of a run without a valid report, and a policy stop keeps none", () => {
  const condition = readExportCondition();
  for (const [outcome, failureClass, isClean, exportsFinal, exportsCheckpoint] of [
    ["success", "", "true", true, true],
    ["failure", "max-turns", "true", false, true],
    ["failure", "review-unposted", "true", false, true],
    ["failure", "schema-invalid", "false", false, true],
    ["failure", "policy-denied", "false", false, false],
    ["failure", "", "", false, false],
  ]) {
    const normalize = {
      outputs: { outcome, "failure-class": failureClass, "execution-file-clean": isClean },
    };
    for (const [checkpoint, isExported] of [
      ["false", exportsFinal],
      ["true", exportsCheckpoint],
    ]) {
      const opts = { outputs: { "export-patch": "true", "export-checkpoint": checkpoint } };
      const steps = { opts, normalize };
      assert.equal(actionsExpression.evaluate(condition, { steps }), isExported, failureClass);
    }
  }
});
