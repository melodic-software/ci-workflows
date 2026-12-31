import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import type { TestContext } from "node:test";

import type { AgentInvocation, AllowedEffect } from "#shared/kernel/index.ts";

import { createExecutionPipeline, type RunAgentPipelineInput } from "../index.ts";
import { TEST_MODELS } from "../invocation-models.fixture.ts";

const MADE_UP_TOKEN = "made-up-value";
const WRITE_STAGE: readonly AllowedEffect[] = ["read-only", "branch-push"];
const READ_STAGE: readonly AllowedEffect[] = ["read-only"];

function git(cwd: string, ...args: readonly string[]): string {
  // Why: the commit's own maintenance runs on in the background and deletes its lock while a test copies the repository.
  return execFileSync("git", ["-c", "maintenance.auto=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    },
  });
}

function write(root: string, name: string, content: string | Buffer, mode = 0o644): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function commitAll(repo: string): void {
  git(repo, "add", "--all");
  git(repo, "commit", "--quiet", "--message", "commit");
}

function makeNestedRepository(directory: string): void {
  fs.mkdirSync(directory, { recursive: true });
  git(directory, "init", "--quiet");
  write(directory, "nested.txt", "nested\n");
  commitAll(directory);
}

function pathThatIsNotUtf8(repo: string): Buffer {
  return Buffer.concat([Buffer.from(path.join(repo, "submodule-")), Buffer.from([0xff])]);
}

const LINES = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join("");

function makeCheckout(repo: string): void {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "--quiet");
  write(repo, ".gitignore", "ignored/\n");
  write(repo, "edited.txt", "before\n");
  write(repo, "deleted.txt", "deleted\n");
  write(repo, "moved.txt", LINES);
  write(repo, "tool.sh", "#!/bin/sh\n");
  write(repo, "image.bin", Buffer.from([0, 1, 2, 3]));
  write(repo, "folder/with space.txt", "before\n");
  fs.symlinkSync("edited.txt", path.join(repo, "link"));
  makeNestedRepository(path.join(repo, "submodule"));
  fs.cpSync(path.join(repo, "submodule"), path.join(repo, "copy"), { recursive: true });
  fs.renameSync(path.join(repo, "copy"), pathThatIsNotUtf8(repo));
  commitAll(repo);
}

function makeRoot(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-patch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeRootWithCheckout(t: TestContext): string {
  const root = makeRoot(t);
  makeCheckout(path.join(root, "repo"));
  return root;
}

async function runStage(
  root: string,
  allowedEffects: readonly AllowedEffect[],
  change: (repo: string) => void,
  {
    invocation,
    startEvent,
    ...input
  }: Partial<Omit<RunAgentPipelineInput, "invocation">> & {
    readonly invocation?: Partial<AgentInvocation>;
    readonly startEvent?: Readonly<Record<string, unknown>>;
  } = {},
) {
  const repo = path.join(root, "repo");
  const outputDir = path.join(root, "out");
  fs.mkdirSync(outputDir, { recursive: true });
  const { outcome, runResult } = await createExecutionPipeline({
    processExecutor: async () => {
      change(repo);
      return {
        exitCode: 0,
        stderr: "",
        stdout: [
          ...(startEvent === undefined ? [] : [startEvent]),
          { type: "result", subtype: "success", num_turns: 1, result: "done" },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n"),
      };
    },
  }).run({
    runId: "gh-run-1",
    stage: "work-implementation",
    harness: "claude-code",
    provider: "anthropic",
    allowedEffects,
    routing: { workType: "coding", capabilityTier: "balanced", enforcement: "catalog-enforced" },
    invocation: {
      promptPath: "",
      workingDir: repo,
      stage: "work-implementation",
      model: TEST_MODELS.claude,
      maxTurns: 10,
      allowedTools: ["read"],
      sandbox: { workspaceDir: repo, readOnlyPaths: [], mode: "external" },
      traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01",
      credential: {
        provider: "env",
        authMode: "oauth-secret",
        envVar: "STAGE_TOKEN",
        secretName: "STAGE_TOKEN",
        value: MADE_UP_TOKEN,
      },
      ...invocation,
    },
    outputDir,
    promptText: "Implement",
    ...input,
  });
  return {
    problems: runResult.harnessProblems ?? [],
    status: runResult.status,
    patch: outcome.patchPath === undefined ? "" : fs.readFileSync(outcome.patchPath, "utf8"),
  };
}

export {
  commitAll,
  git,
  MADE_UP_TOKEN,
  makeCheckout,
  makeNestedRepository,
  makeRoot,
  makeRootWithCheckout,
  pathThatIsNotUtf8,
  READ_STAGE,
  runStage,
  WRITE_STAGE,
  write,
};
