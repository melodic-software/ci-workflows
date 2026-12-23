import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import {
  apiErrorFacts,
  classifyExecutionFailure,
  classifyExecutionFile,
  classifyExecutionMessages,
  creditStopResetsAt,
  extractResetsAt,
  extractResultCostUsd,
  extractResultDurationMs,
  failedShellCalls,
  formatLimitsNotice,
  handoffReasonForFailureClass,
  holdsCredential,
  isCreditStop,
  normalizeEpochTimestamp,
  normalizeIsoTimestamp,
  parseAgentStream,
  scrubCredentials,
} from "./index.ts";

interface JsonObject {
  readonly [key: string]: unknown;
}

type SchemaValidator = ((data: unknown) => boolean) & {
  errors?: readonly JsonObject[] | null | undefined;
};

function findRepoRoot(startDir: string): string {
  let current = startDir;
  for (let depth = 0; depth < 12; depth += 1) {
    if (fs.existsSync(path.join(current, "schemas", "v1"))) {
      return current;
    }
    current = path.dirname(current);
  }
  throw new Error(`Repo root not found from ${startDir}`);
}

function tryCanonicalValidator(): SchemaValidator | null {
  const require = createRequire(import.meta.url);
  let AjvCtor:
    | (new (
        opts: JsonObject,
      ) => {
        addFormat?: (name: string, val: RegExp) => void;
        compile: (schema: JsonObject) => SchemaValidator;
      })
    | undefined;
  try {
    const mod = require("ajv/dist/2020.js") as
      | { default?: typeof AjvCtor }
      | typeof AjvCtor;
    AjvCtor = typeof mod === "function" ? mod : (mod?.default ?? undefined);
  } catch {
    return null;
  }
  if (AjvCtor === undefined) {
    return null;
  }
  const ajv = new AjvCtor({ allErrors: true, strict: false });
  ajv.addFormat?.("uri", /^https?:\/\/\S+$/u);
  ajv.addFormat?.("date-time", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/u);
  const schema = JSON.parse(
    fs.readFileSync(
      path.join(
        findRepoRoot(import.meta.dirname),
        "schemas",
        "v1",
        "canonical-transcript.schema.json",
      ),
      "utf8",
    ),
  ) as JsonObject;
  return ajv.compile(schema);
}

test("parseAgentStream normalizes Claude Code output into schema-valid canonical events", () => {
  const validateCanonical = tryCanonicalValidator();

  const claudeNdjson = [
    JSON.stringify({ type: "system", model: "claude-opus-4-6" }),
    JSON.stringify({
      type: "assistant",
      message: {
        model: "claude-opus-4-6",
        content: [
          { type: "text", text: "Checking diff." },
          { type: "tool_use", id: "tu-1", name: "Read" },
        ],
      },
    }),
    JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        rateLimitType: "five_hour",
        status: "allowed_warning",
        utilization: 0.72,
        resetsAt: 1765656000,
      },
    }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      num_turns: 2,
      total_cost_usd: 0.04,
      duration_ms: 2100,
      structured_output: { verdict: "pass" },
      usage: {
        input_tokens: 120,
        output_tokens: 45,
        cache_read_input_tokens: 30,
      },
    }),
  ].join("\n");

  const claudeParsed = parseAgentStream(claudeNdjson);
  assert.deepEqual(claudeParsed.structuredOutput, { verdict: "pass" });
  assert.equal(claudeParsed.turnsUsed, 2);
  assert.equal(claudeParsed.costUsd, 0.04);
  assert.equal(claudeParsed.usage.inputTokens, 120);
  assert.match(claudeParsed.resetsAt ?? "", /^2025-12-13T/u);

  const answer = (text: string) =>
    JSON.stringify({
      type: "assistant",
      message: { model: "claude-opus-4-6", content: [{ type: "text", text }] },
    });
  const progressParsed = parseAgentStream(
    [
      answer("Checking modified files first."),
      answer('```json\n{"verdict":"pass","findings":[]}\n```'),
    ].join("\n"),
  );
  assert.deepEqual(progressParsed.structuredOutput, {
    verdict: "pass",
    findings: [],
  });
  assert.equal(
    progressParsed.canonicalEvents.filter((ev) => ev.kind === "turn.assistant")
      .length,
    2,
  );

  if (validateCanonical !== null) {
    for (const ev of [
      ...claudeParsed.canonicalEvents,
      ...progressParsed.canonicalEvents,
    ]) {
      assert.equal(
        validateCanonical(ev),
        true,
        JSON.stringify(validateCanonical.errors),
      );
    }
  }
});

test("split metadata helpers normalize epoch and ISO timestamps and preserve cost/duration nullability", () => {
  assert.equal(normalizeEpochTimestamp(0), null);
  assert.match(normalizeEpochTimestamp(1765656000) ?? "", /^2025-12-13T/u);
  assert.match(
    normalizeIsoTimestamp("2026-12-13T18:00:00Z") ?? "",
    /^2026-12-13T18:00:00/u,
  );
  assert.equal(extractResultCostUsd({}), null);
  assert.equal(extractResultCostUsd({ total_cost_usd: 0.12 }), 0.12);
  assert.equal(extractResultDurationMs({ duration_ms: 950 }), 950);
  assert.match(
    extractResetsAt({ resetsAt: "2026-12-13T19:00:00Z" }) ?? "",
    /^2026-12-13T/u,
  );
  assert.match(
    formatLimitsNotice({ maxTurns: true, timeoutMs: 30_000 }, 8),
    /max_turns=8/u,
  );
});

test("classifyExecutionFailure maps all failure signals into closed FailureClass and StopReason values", () => {
  const credit = classifyExecutionFailure({
    exitCode: 1,
    stderr: "Error: Credit balance is too low",
  });
  assert.equal(credit.failureClass, "credit-stop");
  assert.equal(credit.stopReason, "budget-exhausted");
  assert.equal(
    handoffReasonForFailureClass(credit.failureClass),
    "credit-stop",
  );

  const auth = classifyExecutionFailure({
    exitCode: 1,
    stderr: "401 Unauthorized: invalid API key",
  });
  assert.equal(auth.failureClass, "auth");
  assert.equal(auth.stopReason, "auth-failed");

  const rate = classifyExecutionFailure({
    exitCode: 1,
    stderr: "HTTP 429 Too Many Requests",
  });
  assert.equal(rate.failureClass, "rate-limit");
  assert.equal(rate.stopReason, "rate-limited");
  assert.equal(rate.retryable, true);

  const timeout = classifyExecutionFailure({ exitCode: 0, timedOut: true });
  assert.equal(timeout.failureClass, "timeout");
  assert.equal(timeout.stopReason, "timeout");
});

test("scrubCredentials masks longest-first without substring residue", () => {
  const secrets = ["sk-short", "sk-short-extended-secret"];
  const text = "Leak 1: sk-short-extended-secret; Leak 2: sk-short";
  assert.equal(holdsCredential(text, secrets), true);
  const cleaned = scrubCredentials(text, secrets);
  assert.equal(holdsCredential(cleaned, secrets), false);
  assert.equal(cleaned, "Leak 1: [REDACTED]; Leak 2: [REDACTED]");
});

test("execution-classifier handles credit stops, API error facts, failed shell calls, and file classification", () => {
  const creditMessages = [
    { type: "assistant", error: "billing_error", message: { content: [] } },
    {
      type: "result",
      is_error: true,
      api_error_status: 402,
      usage: { output_tokens: 0 },
      errors: [
        '{"error":{"type":"billing_error"},"error_code":"enforced_spend_limit_reached"} Credit balance is too low (req_AbCdEf123456). You will regain access on 2026-12-20 at 14:30 UTC.',
      ],
    },
  ];
  assert.equal(isCreditStop(creditMessages, { exitCode: 1 }), true);
  assert.equal(isCreditStop(creditMessages, { exitCode: 0 }), false);
  assert.equal(creditStopResetsAt(creditMessages), "2026-12-20T14:30:00Z");
  assert.deepEqual(apiErrorFacts(creditMessages), {
    errorType: "billing_error",
    errorCode: "enforced_spend_limit_reached",
    requestId: "req_AbCdEf123456",
  });

  const classified = classifyExecutionMessages(creditMessages, {
    detectCreditStop: true,
    exitCode: 1,
  });
  assert.equal(classified.failureClass, "credit-stop");
  assert.equal(JSON.parse(classified.reviewDetail).class, "credit-stop");

  const missing = classifyExecutionFile("/nonexistent-execution-file.json", {
    installFailed: true,
  });
  assert.equal(missing.failureClass, "install-failed");

  const shellMessages = [
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Bash" },
          { type: "tool_use", id: "t2", name: "Bash" },
          { type: "tool_use", id: "t3", name: "Bash" },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            is_error: true,
            content: "exit 1",
          },
          {
            type: "tool_result",
            tool_use_id: "t2",
            is_error: true,
            content: "exit 1",
          },
          {
            type: "tool_result",
            tool_use_id: "t3",
            is_error: true,
            content: "exit 1",
          },
        ],
      },
    },
  ];
  assert.equal(failedShellCalls(shellMessages), 3);
});
