import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { resolveAgentAdapter } from "../src/slices/adapters/index.mjs";
import type { AgentTelemetryRecord } from "../src/slices/adapters/pipeline.ts";
import { reducePrPipelineVerdicts } from "../src/slices/pr-pipeline/index.mjs";

const HEAD_SHA = "a".repeat(40);

function toolCall(id: string, name: string) {
  return {
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input: {} }] },
  };
}

function toolResult(id: string, content: string, isError: boolean) {
  return {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content,
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
  };
}

function stopped(result: string) {
  return { type: "result", subtype: "success", is_error: true, result };
}

const REFUSED = [
  toolCall("doc-1", "StructuredOutput"),
  toolResult("doc-1", "Output does not match required schema", true),
];
const ACCEPTED = [
  toolCall("doc-2", "StructuredOutput"),
  toolResult("doc-2", "Structured output provided successfully", false),
];
const FAILED_READ = [
  toolCall("read-1", "Read"),
  toolResult("read-1", "File does not exist.", true),
];
const DOCUMENT = {
  type: "result",
  subtype: "success",
  structured_output: { verdict: "pass" },
};
const RATE_LIMIT = stopped("API Error: 429 rate_limit_error");
const CREDIT_STOP = stopped("Credit balance is too low");
const AUTH_FAILED = {
  ...stopped("authentication_error"),
  api_error_status: 401,
};

async function runLeg(
  lane: string,
  events: readonly object[],
  exitCode: number,
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "refused-document-"));
  const promptPath = path.join(dir, "prompt.md");
  writeFileSync(promptPath, "Review the change.");
  const records: AgentTelemetryRecord[] = [];
  try {
    const result = await resolveAgentAdapter({
      providerId: "claude",
      lane,
      hasBwrap: () => true,
      onTelemetry: (record) => records.push(record),
      runProcess: async () => ({
        exitCode,
        stdout: events.map((event) => JSON.stringify(event)).join("\n"),
        stderr: "",
      }),
    }).invoke({
      promptPath,
      workingDir: dir,
      model: "sonnet",
      maxTurns: 8,
      allowedTools: ["read"],
      sandbox: {
        workspaceDir: dir,
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "external",
      },
      traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
      credential: {
        envVar: "ANTHROPIC_API_KEY",
        secretName: "CLAUDE_API_KEY",
        value: "made-up-value",
      },
    });
    const [record] = records;
    assert.ok(record);
    const transcript = record.artifacts?.transcriptPath;
    if (typeof transcript === "string" && transcript !== "") {
      rmSync(path.dirname(transcript), { recursive: true, force: true });
    }
    return { result, record };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function reduceSpec(failureClass: string | null) {
  return reducePrPipelineVerdicts({
    headSha: HEAD_SHA,
    ctxResult: "success",
    stage: "spec-verify",
    runCodeReview: false,
    runSecurityReview: false,
    runSpecVerify: true,
    specEnabled: true,
    specSkip: false,
    specResult: "failure",
    specArtifactData: null,
    shards: [],
    expectedCoverageMode: "full",
    isSameRepo: true,
    degradation: {
      isSameRepo: true,
      specLegOutcomes: [
        {
          leg: "sync",
          result: "failure",
          ...(failureClass !== null ? { failureClass } : {}),
        },
      ],
    },
  });
}

for (const [limit, stop, handoffReason] of [
  ["rate-limit", RATE_LIMIT, "limit-stop"],
  ["credit-stop", CREDIT_STOP, "credit-stop"],
] as const) {
  for (const lane of ["code-review", "security-review", "spec-verify"]) {
    test(`${lane}: a refused document then ${limit} is recorded as other and still hands off`, async () => {
      const { result, record } = await runLeg(lane, [...REFUSED, stop], 1);
      assert.equal(record.failureClass, "other");
      assert.equal(record.handoffReason, handoffReason);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.match(
          result.error.message,
          new RegExp(`refused.*${limit}`, "u"),
        );
      }
    });

    test(`${lane}: ${limit} with no refused document keeps its class`, async () => {
      for (const events of [
        [stop],
        [...FAILED_READ, stop],
        [...ACCEPTED, stop],
      ]) {
        const { record } = await runLeg(lane, events, 1);
        assert.equal(record.failureClass, limit);
        assert.equal(record.handoffReason, handoffReason);
      }
    });
  }
}

test("a refused document changes no other outcome", async () => {
  const work = await runLeg("work", [...REFUSED, RATE_LIMIT], 1);
  assert.equal(work.record.failureClass, "rate-limit");

  const auth = await runLeg("spec-verify", [...REFUSED, AUTH_FAILED], 1);
  assert.equal(auth.record.failureClass, "auth");

  const corrected = await runLeg("spec-verify", [...REFUSED, DOCUMENT], 0);
  assert.equal(corrected.result.ok, true);

  const acceptedThenLimit = await runLeg(
    "spec-verify",
    [...REFUSED, DOCUMENT, RATE_LIMIT],
    1,
  );
  assert.equal(acceptedThenLimit.record.failureClass, "rate-limit");
});

test("spec-verify holds after a refused document and still degrades on a plain limit stop", async () => {
  const refused = await runLeg("spec-verify", [...REFUSED, RATE_LIMIT], 1);
  assert.equal(reduceSpec(refused.record.failureClass).specStatus, "hold");

  const plain = await runLeg("spec-verify", [RATE_LIMIT], 1);
  assert.equal(reduceSpec(plain.record.failureClass).specStatus, "skip");
});
