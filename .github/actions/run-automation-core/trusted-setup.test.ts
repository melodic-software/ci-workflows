import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";

import { executeCommandAsync } from "./cli.ts";
import { makeTemporaryDirectory, withEnv } from "./test-helpers.ts";

const {
  commitFiles,
  git,
}: {
  commitFiles: (repository: string, files: Readonly<Record<string, string>>) => string;
  git: (cwd: string, ...args: readonly string[]) => string;
} = createRequire(import.meta.url)("../../scripts/git-fixtures.cjs");

const SCRIPT = "exit 0\n";
const COMMAND = "bash scripts/setup.sh";
const STAGES_OF_THE_WIRED_WORKFLOWS = ["ad-hoc", "work-implementation"];
const UNUSED_SETUP = { command: "", sha256: "", trustedRef: "", installPlaywright: "true" };

function makeDefaultBranch(setup: object, files: Readonly<Record<string, string>>) {
  const workspaceDir = makeTemporaryDirectory("trusted-setup-");
  git(workspaceDir, "init", "--quiet");
  const stages = Object.fromEntries(
    [...STAGES_OF_THE_WIRED_WORKFLOWS, "research"].map((stage) => [stage, { enabled: true }]),
  );
  const config = JSON.stringify({ schemaVersion: 1, setup, execution: { stages } });
  const commit = commitFiles(workspaceDir, { "automation.json": config, ...files });
  return { workspaceDir, commit };
}

async function resolveSetup(workspaceDir: string, stage: string) {
  const { outputs } = await executeCommandAsync({
    command: "resolve-config",
    workspaceDir,
    configPath: "automation.json",
    stage,
  });
  return {
    command: outputs["setup-pre-sandbox-command"],
    sha256: outputs["setup-pre-sandbox-script-sha256"],
    trustedRef: outputs["setup-trusted-ref"],
    installPlaywright: outputs["setup-install-playwright"],
  };
}

test("resolve-config pins setup to the default-branch commit for each workflow that runs it", async () => {
  const { workspaceDir, commit } = makeDefaultBranch(
    { preSandboxCommand: COMMAND, installPlaywright: true },
    { "scripts/setup.sh": SCRIPT },
  );
  for (const stage of STAGES_OF_THE_WIRED_WORKFLOWS) {
    assert.deepEqual(await resolveSetup(workspaceDir, stage), {
      command: COMMAND,
      sha256: hash("sha256", SCRIPT),
      trustedRef: commit,
      installPlaywright: "true",
    });
  }
});

test("resolve-config names a setup script that is missing", async () => {
  const { workspaceDir } = makeDefaultBranch({ preSandboxCommand: "bash scripts/typo.sh" }, {});
  await assert.rejects(
    resolveSetup(workspaceDir, "work-implementation"),
    /setup\.preSandboxCommand target does not exist: scripts\/typo\.sh/u,
  );
});

test("a broken setup command does not stop a stage that does not run setup, or that is off", async () => {
  const { workspaceDir } = makeDefaultBranch({ preSandboxCommand: "bash scripts/typo.sh" }, {});
  assert.deepEqual(await resolveSetup(workspaceDir, "research"), UNUSED_SETUP);
  await withEnv({ ANTHROPIC_PROVIDER_DISABLED: "true" }, async () => {
    assert.deepEqual(await resolveSetup(workspaceDir, "work-implementation"), {
      ...UNUSED_SETUP,
      installPlaywright: "false",
    });
  });
});

test("resolve-config installs Playwright unless the repository switches it off", async () => {
  for (const [setup, installPlaywright] of [
    [{}, "true"],
    [{ installPlaywright: true }, "true"],
    [{ installPlaywright: false }, "false"],
  ] as const) {
    const { workspaceDir } = makeDefaultBranch(setup, {});
    for (const stage of ["ad-hoc", "pull-request-unblocking"]) {
      const resolved = await resolveSetup(workspaceDir, stage);
      assert.deepEqual(resolved, { ...UNUSED_SETUP, installPlaywright }, stage);
    }
  }
});
