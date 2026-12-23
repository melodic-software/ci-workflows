import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import {
  renderStickyCard,
  sanitizeJudgeProvenance,
} from "#automation-core/presentation";
import { executeCommandAsync } from "./cli.ts";

const STARTED = { type: "system", subtype: "init", model: "started-model" };
const RESULT = {
  type: "result",
  subtype: "success",
  num_turns: 1,
  structured_output: { verdict: "pass" },
  usage: { input_tokens: 1, output_tokens: 1 },
};

function response(model: string, id: string, parent: string | null = null) {
  return {
    type: "assistant",
    parent_tool_use_id: parent,
    message: { id, model, content: [{ type: "text", text: "done" }] },
  };
}

function readSpanModels(file: string) {
  const [line = ""] = readFileSync(file, "utf8").split("\n");
  const { attributes } =
    JSON.parse(line).resourceSpans[0].scopeSpans[0].spans[0];
  const read = (key: string) =>
    attributes.find((entry: { key: string }) => entry.key === key)?.value
      .stringValue;
  return {
    requested: read("gen_ai.request.model"),
    answered: read("gen_ai.response.model"),
  };
}

async function review(t: TestContext, events: readonly object[]) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "answering-model-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previousToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "made-up-value";
  t.after(() => {
    if (previousToken === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = previousToken;
    }
  });
  const promptPath = path.join(dir, "prompt.md");
  writeFileSync(promptPath, "Review.");
  const { outputs } = await executeCommandAsync({
    command: "invoke-agent-adapter",
    workspaceDir: process.cwd(),
    stage: "code-review",
    runProcess: async () => ({
      exitCode: 0,
      stdout: events.map((event) => JSON.stringify(event)).join("\n"),
      stderr: "",
      timedOut: false,
    }),
    payload: {
      providerId: "claude",
      model: "requested-model",
      promptPath,
      outputDir: path.join(dir, "out"),
      workingDir: process.cwd(),
      allowedTools: ["Read"],
    },
  });
  const runResult = JSON.parse(
    readFileSync(outputs["run-result-file"] ?? "", "utf8"),
  );
  const judgeProvenance = sanitizeJudgeProvenance(runResult.judgeProvenance);
  assert.ok(judgeProvenance);
  const published = path.join(dir, "published.jsonl");
  await executeCommandAsync({
    command: "emit-telemetry",
    workspaceDir: dir,
    stage: "code-review",
    payload: {
      stage: "code-review",
      capability: "code-review",
      taskResult: "success",
      models: outputs["models-used"]?.split(","),
      turns: Number(outputs["turns-used"]),
      outputTokens: runResult.usage.outputTokens,
      otelOutputFile: published,
    },
  });
  return {
    comment: renderStickyCard({
      capability: "code-review",
      heading: "Review",
      outcome: "pass",
      judgeProvenance,
    }),
    requested: runResult.model,
    run: readSpanModels(outputs["otel-file"] ?? ""),
    published: readSpanModels(published),
  };
}

test("the Judge line and both traces name the model that answered", async (t) => {
  const { comment, requested, run, published } = await review(t, [
    STARTED,
    response("started-model", "m1"),
    response("helper-model", "m2", "agent-1"),
    response("answering-model", "m3"),
    response("<synthetic>", "m4"),
    RESULT,
  ]);
  assert.match(comment, /^Judge: `answering-model` /mu);
  assert.equal(requested, "requested-model");
  assert.deepEqual(run, {
    requested: "requested-model",
    answered: "answering-model",
  });
  assert.equal(published.answered, "answering-model");
});

test("a run that reports no model keeps the requested name in the Judge line", async (t) => {
  const { comment, run } = await review(t, [RESULT]);
  assert.match(comment, /^Judge: `requested-model` /mu);
  assert.deepEqual(run, { requested: "requested-model", answered: undefined });
});

for (const [name, events] of Object.entries({
  "stops before the first response": [STARTED],
  "ends because the account may not use the model": [
    STARTED,
    response("<synthetic>", "m1"),
    {
      ...RESULT,
      is_error: true,
      api_error_status: 404,
      result: "API Error",
      structured_output: undefined,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  ],
})) {
  test(`a run that ${name} names no answering model`, async (t) => {
    const { comment, run, published } = await review(t, events);
    assert.match(comment, /^Judge: `requested-model` /mu);
    assert.equal(run.answered, undefined);
    assert.equal(published.answered, undefined);
  });
}
