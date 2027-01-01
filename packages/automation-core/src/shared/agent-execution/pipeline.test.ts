import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createExecutionPipeline, MISSING_CHECK_TOOLS_FILE } from "./index.ts";
import { TEST_MODELS } from "./invocation-models.fixture.ts";
import {
  dirtyAfterFirstStatus,
  EXPLORATION_REQUEST,
  makeInvocation,
  successExecutor,
  withTempRoot,
} from "./pipeline.fixture.ts";

test("7-step pipeline scrubs recursive AGENT_CREDENTIAL BEFORE parsing/writing artifacts and emits OTel + run-result", async () => {
  await withTempRoot("auto-pipeline-", async (tempRoot, outputDir) => {
    const pipeline = createExecutionPipeline({
      processExecutor: async () => ({
        exitCode: 0,
        stderr: "Auth header leak x-session-key=header-secret-5555",
        stdout: [
          JSON.stringify({ type: "system", model: TEST_MODELS.claude }),
          JSON.stringify({
            type: "result",
            subtype: "success",
            num_turns: 1,
            usage: { input_tokens: 100, output_tokens: 25 },
            structured_output: {
              verdict: "pass",
              summary:
                "Echoed super-secret-oauth-9876 and aux-secret-token-xyz and nested-meta-secret-111",
            },
          }),
        ].join("\n"),
      }),
    });

    const report = await pipeline.run({
      runId: "gh-run-100",
      capability: "pull-request-review",
      stage: "code-review",
      harness: "claude-code",
      provider: "anthropic",
      routing: {
        workType: "review",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
        catalogSha: "0123456789abcdef0123456789abcdef01234567",
      },
      judgeProvenance: {
        catalogSha: "0123456789abcdef0123456789abcdef01234567",
        resolvedModelId: TEST_MODELS.claude,
        rubricHash: "abcdef0123456789".repeat(4),
      },
      invocation: makeInvocation(tempRoot),
      outputDir,
      promptText: "Review codebase cleanly.",
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["verdict", "summary"],
        properties: { verdict: { enum: ["pass", "fail"] }, summary: { type: "string" } },
      },
    });

    assert.equal(report.runResult.status, "pass");
    assert.equal(report.runResult.stopReason, "completed");
    assert.equal(report.outcome.discloseLimits?.maxTurns, true);
    assert.ok(
      report.outcome.durationMs !== null &&
        report.outcome.durationMs !== undefined &&
        report.outcome.durationMs >= 0,
    );

    const writtenTranscript = fs.readFileSync(report.outcome.transcriptPath, "utf8");
    const writtenOutput = fs.readFileSync(report.outcome.structuredOutputPath ?? "", "utf8");
    const writtenOtel = fs.readFileSync(report.outcome.otelFile ?? "", "utf8");

    for (const secret of [
      "super-secret-oauth-9876",
      "aux-secret-token-xyz",
      "header-secret-5555",
      "nested-meta-secret-111",
    ]) {
      assert.equal(writtenTranscript.includes(secret), false);
      assert.equal(writtenOutput.includes(secret), false);
      assert.equal(writtenOtel.includes(secret), false);
    }
    assert.equal(writtenOtel.includes("factory."), false);
  });
});

test("mandatory Ajv structured output validator rejects invalid output even when harness claims native schema support", async () => {
  await withTempRoot("auto-ajv-fail-", async (tempRoot, outputDir) => {
    const pipeline = createExecutionPipeline({
      processExecutor: successExecutor({
        usage: { input_tokens: 10, output_tokens: 5 },
        structured_output: { verdict: "invalid-token" },
      }),
    });

    const report = await pipeline.run({
      runId: "gh-run-101",
      stage: "work-implementation",
      harness: "claude-code",
      provider: "anthropic",
      routing: { workType: "coding", capabilityTier: "balanced", enforcement: "catalog-enforced" },
      invocation: makeInvocation(tempRoot, { stage: "work-implementation" }),
      outputDir,
      promptText: "Implement.",
      jsonSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        additionalProperties: false,
        required: ["verdict"],
        properties: { verdict: { enum: ["pass", "fail"] } },
      },
    });

    assert.equal(report.runResult.status, "error");
    assert.equal(report.runResult.failureClass, "schema-invalid");
    assert.equal(report.runResult.stopReason, "schema-invalid");
  });
});

test("workspace patch validator detects read-only violations and exports diff patches on write stages", async () => {
  await withTempRoot("auto-patch-", async (tempRoot, outRo) => {
    const outRw = path.join(tempRoot, "out-rw");
    fs.mkdirSync(outRw, { recursive: true });
    const pipeline = createExecutionPipeline({
      processExecutor: successExecutor({ result: "done" }),
    });

    const roReport = await pipeline.run({
      runId: "gh-run-102",
      ...EXPLORATION_REQUEST,
      allowedEffects: ["read-only"],
      invocation: makeInvocation(tempRoot, { stage: "exploration" }),
      outputDir: outRo,
      promptText: "Explore",
      gitExecutor: dirtyAfterFirstStatus(" M unauthorized-file.ts\n"),
    });
    assert.equal(roReport.runResult.status, "fail");
    assert.equal(roReport.runResult.failureClass, "policy-denied");
    assert.equal(roReport.runResult.stopReason, "policy-blocked");

    for (const [stdout, exportPatchOnSuccess, status, problem] of [
      ["?? coverage/\n", false, "pass", "left untracked files: coverage/"],
      ["?? coverage/\n", true, "fail", "modified workspace paths: coverage/"],
      ["D  a.ts\n?? a.ts\n", false, "fail", "modified workspace paths: a.ts"],
    ] as const) {
      const report = await pipeline.run({
        runId: "gh-run-104",
        ...EXPLORATION_REQUEST,
        allowedEffects: ["read-only"],
        invocation: makeInvocation(tempRoot, { stage: "exploration" }),
        outputDir: outRo,
        promptText: "Explore",
        exportPatchOnSuccess,
        gitExecutor: dirtyAfterFirstStatus(stdout),
      });
      assert.equal(report.runResult.status, status, problem);
      assert.equal(report.outcome.patchPath, undefined);
      assert.deepEqual(report.runResult.harnessProblems, [`Read-only stage ${problem}`]);
    }

    const rwReport = await pipeline.run({
      runId: "gh-run-103",
      stage: "work-implementation",
      harness: "claude-code",
      provider: "anthropic",
      allowedEffects: ["read-only", "branch-push"],
      routing: { workType: "coding", capabilityTier: "balanced", enforcement: "catalog-enforced" },
      invocation: makeInvocation(tempRoot, { stage: "work-implementation" }),
      outputDir: outRw,
      promptText: "Implement",
      gitExecutor: dirtyAfterFirstStatus(
        " M feature.ts\n",
        "diff --git a/feature.ts b/feature.ts\n+ok\n",
      ),
    });
    assert.equal(rwReport.runResult.status, "pass");
    assert.ok(rwReport.outcome.patchPath !== undefined);
    assert.match(fs.readFileSync(rwReport.outcome.patchPath, "utf8"), /\+ok/u);
  });
});

test("the exported patch of a write stage includes files the stage created", async () => {
  await withTempRoot("auto-new-file-", async (tempRoot, outputDir) => {
    const repo = path.join(tempRoot, "repo");
    fs.mkdirSync(path.join(repo, ".automation-context"), { recursive: true });
    const gitExecutor = async (
      args: readonly string[],
      cwd: string,
      { stdin = "" }: { readonly stdin?: string } = {},
    ) => ({
      exitCode: 0,
      stdout: execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        input: stdin,
        env: { PATH: process.env.PATH ?? "" },
      }),
    });
    await gitExecutor(["init", "--quiet"], repo);
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    await gitExecutor([...identity, "commit", "--quiet", "--allow-empty", "-m", "base"], repo);
    const succeed = successExecutor({ result: "done" });
    const pipeline = createExecutionPipeline({
      processExecutor: async () => {
        fs.writeFileSync(path.join(repo, "created.ts"), "created\n");
        fs.writeFileSync(path.join(repo, ".automation-context", "input.txt"), "context\n");
        return succeed();
      },
    });

    const { outcome } = await pipeline.run({
      runId: "gh-run-107",
      ...EXPLORATION_REQUEST,
      stage: "work-implementation",
      allowedEffects: ["read-only", "branch-push"],
      invocation: makeInvocation(repo, { stage: "work-implementation" }),
      outputDir,
      promptText: "Implement",
      gitExecutor,
    });
    const patch = fs.readFileSync(outcome.patchPath ?? "", "utf8");
    assert.match(patch, /^\+created$/mu);
    assert.doesNotMatch(patch, /automation-context/u);
  });
});

test("the owner's standing instructions come before the task, and a run without them stops", async () => {
  await withTempRoot("auto-standing-", async (tempRoot, outputDir) => {
    const instructions = path.join(tempRoot, "instructions.md");
    fs.writeFileSync(instructions, "- **Reuse:** Check first.\n");
    const run = (standingInstructionsPath: string) =>
      createExecutionPipeline({
        processExecutor: successExecutor({ structured_output: { ok: true } }),
      }).run({
        ...EXPLORATION_REQUEST,
        runId: "run-standing",
        capability: "exploration",
        invocation: makeInvocation(tempRoot),
        outputDir,
        promptText: "Explore the code.",
        standingInstructionsPath,
      });

    const { prepared } = await run(instructions);
    assert.match(
      prepared.stdinText,
      /<standing-instructions>\n- \*\*Reuse:\*\* Check first\.\n<\/standing-instructions>\n\nExplore the code\./u,
    );

    fs.writeFileSync(instructions, "\n");
    await assert.rejects(run(instructions), { code: "STANDING_INSTRUCTIONS_MISSING" });
    await assert.rejects(run(path.join(tempRoot, "absent.md")), {
      code: "STANDING_INSTRUCTIONS_MISSING",
    });
  });
});

test("the prompt names each check tool that the run could not install", async (t) => {
  await withTempRoot("missing-tools-", async (tempRoot, outputDir) => {
    const saved = process.env.RUNNER_TEMP;
    t.after(() => {
      if (saved === undefined) delete process.env.RUNNER_TEMP;
      else process.env.RUNNER_TEMP = saved;
    });
    process.env.RUNNER_TEMP = tempRoot;
    const prompt = async () => {
      const { prepared } = await createExecutionPipeline({
        processExecutor: successExecutor({ structured_output: { ok: true } }),
      }).run({
        ...EXPLORATION_REQUEST,
        runId: "run-missing-tools",
        capability: "exploration",
        invocation: makeInvocation(tempRoot),
        outputDir,
        promptText: "Explore the code.",
      });
      return prepared.stdinText ?? "";
    };
    assert.doesNotMatch(await prompt(), /could not set up/u);
    const problem = {
      category: "silent-degradation",
      tool: "ruff",
      silentFailure: true,
      summary: "The agent ran without ruff: changed hash",
    };
    fs.writeFileSync(path.join(tempRoot, MISSING_CHECK_TOOLS_FILE), `${JSON.stringify(problem)}\n`);
    assert.match(
      await prompt(),
      /Explore the code\.\n\nThis run could not set up[^\n]+as not run, never as passed[^\n]+\n- The agent ran without ruff: changed hash\n/u,
    );
  });
});
