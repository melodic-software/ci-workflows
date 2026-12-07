import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ok } from "#shared/result.ts";
import {
  holdsCredential,
  startLocalOtlpReceiver,
  withOtlpReceiver,
} from "./index.mjs";

const TRACE_ID = "33284f6935ab289df17507682acc6c66";
const SPAN_ID = "f2dbb4000de882fa";
const BENIGN_USER_ID =
  "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const R2_SECRET_HEX =
  "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
const CUSTOM_TOKEN_HEX =
  "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
const R2_KEY_PAIR_RULE = /^(?=.*\b[0-9a-f]{32}\b)(?=.*\b[0-9a-f]{64}\b)/im;

/**
 * @param {string} outDir
 * @param {string} credentialValue
 * @returns {import("./pipeline-types.ts").AgentPipelineContext}
 */
function makeMiddlewareContext(outDir, credentialValue) {
  return {
    providerId: "claude",
    request: {
      promptPath: path.join(outDir, "prompt.md"),
      workingDir: outDir,
      model: "sonnet",
      maxTurns: 4,
      allowedTools: ["Read"],
      sandbox: {
        workspaceDir: outDir,
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: "external",
      },
      traceparent: `00-${TRACE_ID}-${SPAN_ID}-01`,
      credential: {
        envVar: "ANTHROPIC_API_KEY",
        secretName: "CLAUDE_API_KEY",
        value: credentialValue,
      },
    },
    secretValues: [credentialValue],
    trace: {
      traceparent: `00-${TRACE_ID}-${SPAN_ID}-01`,
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      parentSpanId: null,
      startTimeMs: 1_700_000_000_000,
    },
    envOverrides: {},
    envUnsetPatterns: [],
    metadata: {},
  };
}

/**
 * @param {string} endpoint
 * @param {string} urlPath
 * @param {string} body
 */
async function postOtlp(endpoint, urlPath, body) {
  const response = await fetch(`${endpoint}${urlPath}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  assert.equal(response.status, 200);
}

test("startLocalOtlpReceiver strips user.id from resource, scope, span, event, link, and log attributes while keeping traceId and gen_ai/cicd attributes", async () => {
  const receiver = await startLocalOtlpReceiver();
  const traceBody = JSON.stringify({
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "claude-code" } },
            { key: "user.id", value: { stringValue: BENIGN_USER_ID } },
          ],
        },
        scopeSpans: [
          {
            scope: {
              name: "claude.otel",
              attributes: [
                { key: "user.id", value: { stringValue: BENIGN_USER_ID } },
              ],
            },
            spans: [
              {
                traceId: TRACE_ID,
                spanId: SPAN_ID,
                name: "claude.turn",
                attributes: [
                  { key: "user.id", value: { stringValue: BENIGN_USER_ID } },
                  {
                    key: "gen_ai.system",
                    value: { stringValue: "anthropic" },
                  },
                  {
                    key: "gen_ai.usage.input_tokens",
                    value: { intValue: "1200" },
                  },
                  {
                    key: "cicd.pipeline.name",
                    value: { stringValue: "factory-pr-pipeline" },
                  },
                  { key: "cost_usd", value: { doubleValue: 0.042 } },
                ],
                events: [
                  {
                    name: "api_request",
                    attributes: [
                      {
                        key: "user.id",
                        value: { stringValue: BENIGN_USER_ID },
                      },
                      {
                        key: "gen_ai.request.model",
                        value: { stringValue: "claude-sonnet-4-6" },
                      },
                    ],
                  },
                ],
                links: [
                  {
                    traceId: TRACE_ID,
                    spanId: SPAN_ID,
                    attributes: [
                      {
                        key: "user.id",
                        value: { stringValue: BENIGN_USER_ID },
                      },
                      { key: "link.role", value: { stringValue: "parent" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  const logBody = JSON.stringify({
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: "user.id", value: { stringValue: BENIGN_USER_ID } },
            { key: "service.name", value: { stringValue: "claude-code" } },
          ],
        },
        scopeLogs: [
          {
            logRecords: [
              {
                traceId: TRACE_ID,
                spanId: SPAN_ID,
                attributes: [
                  { key: "user.id", value: { stringValue: BENIGN_USER_ID } },
                  {
                    key: "gen_ai.usage.output_tokens",
                    value: { intValue: "350" },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  await postOtlp(receiver.endpoint, "/v1/traces", traceBody);
  await postOtlp(receiver.endpoint, "/v1/logs", logBody);
  const { text, dropped } = await receiver.stop();
  assert.equal(dropped, 0);

  const lines = text.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.equal(line.includes("user.id"), false);
    assert.equal(line.includes(BENIGN_USER_ID), false);
    assert.equal(R2_KEY_PAIR_RULE.test(line), false);
  }

  const parsedTrace = JSON.parse(lines[0] ?? "{}");
  assert.deepEqual(parsedTrace.resourceSpans[0].resource.attributes, [
    { key: "service.name", value: { stringValue: "claude-code" } },
  ]);
  assert.deepEqual(
    parsedTrace.resourceSpans[0].scopeSpans[0].scope.attributes,
    [],
  );
  const span = parsedTrace.resourceSpans[0].scopeSpans[0].spans[0];
  assert.equal(span.traceId, TRACE_ID);
  assert.equal(span.spanId, SPAN_ID);
  assert.deepEqual(span.attributes, [
    { key: "gen_ai.system", value: { stringValue: "anthropic" } },
    { key: "gen_ai.usage.input_tokens", value: { intValue: "1200" } },
    {
      key: "cicd.pipeline.name",
      value: { stringValue: "factory-pr-pipeline" },
    },
    { key: "cost_usd", value: { doubleValue: 0.042 } },
  ]);
  assert.deepEqual(span.events[0].attributes, [
    {
      key: "gen_ai.request.model",
      value: { stringValue: "claude-sonnet-4-6" },
    },
  ]);
  assert.deepEqual(span.links[0].attributes, [
    { key: "link.role", value: { stringValue: "parent" } },
  ]);

  const parsedLog = JSON.parse(lines[1] ?? "{}");
  assert.deepEqual(parsedLog.resourceLogs[0].resource.attributes, [
    { key: "service.name", value: { stringValue: "claude-code" } },
  ]);
  const logRecord = parsedLog.resourceLogs[0].scopeLogs[0].logRecords[0];
  assert.equal(logRecord.traceId, TRACE_ID);
  assert.deepEqual(logRecord.attributes, [
    { key: "gen_ai.usage.output_tokens", value: { intValue: "350" } },
  ]);
});

test("startLocalOtlpReceiver preserves non-user.id 64-hex credential attributes and withOtlpReceiver withholds fail-closed", async () => {
  const receiver = await startLocalOtlpReceiver();
  const payloadWithSecret = JSON.stringify({
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "user.id", value: { stringValue: BENIGN_USER_ID } },
            { key: "r2.secret", value: { stringValue: R2_SECRET_HEX } },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: TRACE_ID,
                spanId: SPAN_ID,
                attributes: [
                  {
                    key: "custom.token",
                    value: { stringValue: CUSTOM_TOKEN_HEX },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });

  await postOtlp(receiver.endpoint, "/v1/traces", payloadWithSecret);
  const { text } = await receiver.stop();
  assert.equal(text.includes(BENIGN_USER_ID), false);
  assert.equal(text.includes(R2_SECRET_HEX), true);
  assert.equal(text.includes(CUSTOM_TOKEN_HEX), true);
  assert.equal(R2_KEY_PAIR_RULE.test(text), true);
  assert.equal(holdsCredential(text, [R2_SECRET_HEX]), true);

  const outDir = mkdtempSync(path.join(os.tmpdir(), "factory-otlp-cred-"));
  try {
    const middleware = withOtlpReceiver({ outputDir: outDir });
    const ctx = makeMiddlewareContext(outDir, R2_SECRET_HEX);
    const result = await middleware(ctx, async (innerCtx) => {
      const endpoint = innerCtx.envOverrides.OTEL_EXPORTER_OTLP_ENDPOINT;
      assert.ok(endpoint);
      await postOtlp(endpoint, "/v1/traces", payloadWithSecret);
      return ok({
        transcriptPath: path.join(outDir, "transcript.jsonl"),
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          contextWindowTokens: 2,
        },
        turnsUsed: 1,
      });
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.otelFile, undefined);
    }
    assert.equal(ctx.metadata.otelFile, "");
    assert.match(String(ctx.metadata.telemetryWarning), /held a credential/u);
    assert.equal(existsSync(path.join(outDir, "otel.jsonl")), false);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("withOtlpReceiver writes clean otel.jsonl when only benign user.id accompanied traceId", async () => {
  const outDir = mkdtempSync(path.join(os.tmpdir(), "factory-otlp-clean-"));
  try {
    const middleware = withOtlpReceiver({ outputDir: outDir });
    const ctx = makeMiddlewareContext(
      outDir,
      "sk-ant-test-secret-value-123456",
    );
    const result = await middleware(ctx, async (innerCtx) => {
      const endpoint = innerCtx.envOverrides.OTEL_EXPORTER_OTLP_ENDPOINT;
      assert.ok(endpoint);
      await postOtlp(
        endpoint,
        "/v1/traces",
        JSON.stringify({
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: "user.id", value: { stringValue: BENIGN_USER_ID } },
                ],
              },
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: TRACE_ID,
                      spanId: SPAN_ID,
                      attributes: [
                        {
                          key: "gen_ai.system",
                          value: { stringValue: "anthropic" },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
      );
      return ok({
        transcriptPath: path.join(outDir, "transcript.jsonl"),
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          contextWindowTokens: 2,
        },
        turnsUsed: 1,
      });
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.ok(result.value.otelFile);
      const written = readFileSync(result.value.otelFile, "utf8");
      assert.equal(written.includes(BENIGN_USER_ID), false);
      assert.equal(written.includes(TRACE_ID), true);
      assert.equal(R2_KEY_PAIR_RULE.test(written), false);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
