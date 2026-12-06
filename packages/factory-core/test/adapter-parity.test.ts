import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";

import type { AgentInvocation } from "../src/shared/types.ts";
import {
  getProviderMetadata,
  holdsCredential,
  PROVIDER_CATALOG,
  parseSealPublicKey,
  resolveAgentAdapter,
  resolveProviderCredentialBinding,
  resolveRunnerCredentialValue,
  SEAL_FORMAT_VERSION,
  sealLanePayload,
  startLocalOtlpReceiver,
  TELEMETRY_PAYLOAD_NAME,
  TRANSCRIPT_PAYLOAD_NAME,
  TranscriptSealError,
} from "../src/slices/adapters/index.mjs";
import type { AgentTelemetryRecord } from "../src/slices/adapters/pipeline.ts";

function makeTempWorkspace() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-wave3b-parity-"));
  mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
  writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  const promptPath = path.join(dir, "prompt.md");
  writeFileSync(
    promptPath,
    "Inspect diff and emit structured verdict.",
    "utf8",
  );
  return {
    dir,
    promptPath,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeInvocation(
  dir: string,
  promptPath: string,
  overrides: Partial<AgentInvocation> = {},
): AgentInvocation {
  return {
    promptPath,
    workingDir: dir,
    model: "sonnet",
    maxTurns: 10,
    allowedTools: ["Read", "Grep"],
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
      value: "sk-ant-parity-secret-value-1234",
    },
    ...overrides,
  };
}

function generateTestSealKeypair() {
  const pair = crypto.generateKeyPairSync("x25519");
  const rawPub = pair.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  const keyId = crypto
    .createHash("sha256")
    .update(rawPub)
    .digest("hex")
    .slice(0, 16);
  return {
    privateKey: pair.privateKey,
    rawPub,
    keyId,
    publicKeyLine: `x25519 ${keyId} ${rawPub.toString("base64")}`,
  };
}

interface UnsealLanePayloadInput {
  readonly sealed: Buffer;
  readonly privateKey: crypto.KeyObject;
  readonly rawPub: Buffer;
  readonly payloadName: string;
  readonly runId: string;
  readonly jobId: string;
}

function unsealLanePayload({
  sealed,
  privateKey,
  rawPub,
  payloadName,
  runId,
  jobId,
}: UnsealLanePayloadInput): Buffer {
  const version = sealed[0];
  assert.equal(version, SEAL_FORMAT_VERSION);
  const header = sealed.subarray(0, 1 + 8 + 32 + 12);
  const epk = header.subarray(9, 41);
  const nonce = header.subarray(41, 53);
  const tag = sealed.subarray(sealed.length - 16);
  const ciphertext = sealed.subarray(53, sealed.length - 16);
  const bound = Buffer.from(
    `lane-output/v${SEAL_FORMAT_VERSION}\0${payloadName}\0${runId}\0${jobId}`,
  );
  const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
  const epkObj = crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, epk]),
    format: "der",
    type: "spki",
  });
  const shared = crypto.diffieHellman({ privateKey, publicKey: epkObj });
  const key = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      shared,
      Buffer.concat([epk, rawPub]),
      Buffer.concat([bound, Buffer.from([0]), header]),
      32,
    ),
  );
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.concat([header, bound]));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

test("Declarative PROVIDER_CATALOG resolves metadata, credential kinds, and runner env vars without ladders", () => {
  assert.equal(getProviderMetadata("claude").genAiSystem, "anthropic");
  assert.equal(getProviderMetadata("codex").defaultSandboxMode, "external");
  assert.equal(
    getProviderMetadata("custom-command").defaultSandboxMode,
    "bwrap",
  );
  assert.equal(getProviderMetadata("custom-command").requiresCredential, false);
  assert.equal(getProviderMetadata("custom-command").requiresCommand, true);
  assert.throws(() => getProviderMetadata("unknown-provider"), RangeError);

  assert.deepEqual(resolveProviderCredentialBinding("claude", "api-key"), {
    envVar: "ANTHROPIC_API_KEY",
    secretName: "CLAUDE_API_KEY",
  });
  assert.deepEqual(resolveProviderCredentialBinding("claude", "subscription"), {
    envVar: "CLAUDE_CODE_OAUTH_TOKEN",
    secretName: "CLAUDE_CODE_OAUTH_TOKEN",
  });
  assert.deepEqual(resolveProviderCredentialBinding("claude", "fallback"), {
    envVar: "CLAUDE_CODE_OAUTH_TOKEN",
    secretName: "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
  });
  assert.deepEqual(resolveProviderCredentialBinding("codex", "api-key"), {
    envVar: "OPENAI_API_KEY",
    secretName: "OPENAI_API_KEY",
  });

  assert.equal(
    resolveRunnerCredentialValue("gemini", {
      FACTORY_GEMINI_CREDENTIAL: "gem-1",
      FACTORY_AGENT_CREDENTIAL: "fallback",
    }),
    "gem-1",
  );
  assert.equal(
    resolveRunnerCredentialValue("gemini", {
      FACTORY_AGENT_CREDENTIAL: "fallback",
    }),
    "fallback",
  );
  assert.equal(
    PROVIDER_CATALOG.claude.otlpEnv.CLAUDE_CODE_ENABLE_TELEMETRY,
    "1",
  );
});

test("Local OTLP receiver enforces loopback, gzip, byte cap, and credential withholding", async () => {
  const receiver = await startLocalOtlpReceiver({ maxBytes: 512 });
  assert.match(receiver.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/u);

  const badPath = await fetch(`${receiver.endpoint}/v1/metrics`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resourceMetrics: [] }),
  });
  assert.equal(badPath.status, 404);

  const badMethod = await fetch(`${receiver.endpoint}/v1/traces`, {
    method: "GET",
  });
  assert.equal(badMethod.status, 405);

  const badType = await fetch(`${receiver.endpoint}/v1/traces`, {
    method: "POST",
    headers: { "content-type": "application/x-protobuf" },
    body: "binary",
  });
  assert.equal(badType.status, 415);

  const tracePayload = JSON.stringify({
    resourceSpans: [{ scopeSpans: [{ spans: [{ name: "claude.turn" }] }] }],
  });
  const okTrace = await fetch(`${receiver.endpoint}/v1/traces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: tracePayload,
  });
  assert.equal(okTrace.status, 200);

  const logPayload = JSON.stringify({
    resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: "ok" }] }] }],
  });
  const okGzipLog = await fetch(`${receiver.endpoint}/v1/logs`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-encoding": "gzip",
    },
    body: zlib.gzipSync(Buffer.from(logPayload, "utf8")),
  });
  assert.equal(okGzipLog.status, 200);

  const tooBig = await fetch(`${receiver.endpoint}/v1/logs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      resourceLogs: [{ scopeLogs: [{ pad: "x".repeat(600) }] }],
    }),
  });
  assert.equal(tooBig.status, 413);

  const stopped = await receiver.stop();
  assert.equal(stopped.dropped, 1);
  const lines = stopped.text.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0] ?? "{}"), JSON.parse(tracePayload));
  assert.deepEqual(JSON.parse(lines[1] ?? "{}"), JSON.parse(logPayload));
});

test("Adapter pipeline captures OTLP telemetry, seals transcript+otel with X25519, and writes report-lane-outcome compatible execution.json + log-file", async () => {
  const ws = makeTempWorkspace();
  const keys = generateTestSealKeypair();
  let cleanupDir = "";
  try {
    const telemetryRecords: AgentTelemetryRecord[] = [];
    let capturedEnv: Readonly<Record<string, string>> = {};

    const adapter = resolveAgentAdapter({
      providerId: "claude",
      lane: "code-review",
      role: "reviews",
      enableOtlpReceiver: true,
      sealTranscript: {
        publicKey: keys.publicKeyLine,
        runId: "1234567",
        jobId: "code-review-api-key",
      },
      onTelemetry: (r) => telemetryRecords.push(r),
      runProcess: async (_cmd, _args, opts) => {
        capturedEnv = opts.env;
        const endpoint = opts.env.OTEL_EXPORTER_OTLP_ENDPOINT;
        assert.ok(endpoint?.startsWith("http://127.0.0.1:"));
        assert.equal(opts.env.CLAUDE_CODE_ENABLE_TELEMETRY, "1");
        assert.equal(opts.env.OTEL_EXPORTER_OTLP_PROTOCOL, "http/json");
        await fetch(`${endpoint}/v1/traces`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            resourceSpans: [{ scopeSpans: [{ spans: [{ name: "leg" }] }] }],
          }),
        });
        return {
          exitCode: 0,
          stdout: [
            JSON.stringify({
              type: "assistant",
              message: {
                model: "claude-sonnet-4-6",
                usage: {
                  input_tokens: 500,
                  output_tokens: 120,
                  cache_read_input_tokens: 1000,
                  cache_creation_input_tokens: 50,
                },
              },
            }),
            JSON.stringify({
              type: "rate_limit_event",
              rate_limit_info: {
                rateLimitType: "five_hour",
                utilization: 0.42,
                resetsAt: 1_765_000_000,
                status: "allowed",
              },
            }),
            JSON.stringify({
              type: "result",
              subtype: "success",
              is_error: false,
              num_turns: 2,
              duration_ms: 4200,
              total_cost_usd: 0.031,
              modelUsage: { "claude-sonnet-4-6": {} },
              structured_output: { verdict: "pass", findings: [] },
            }),
          ].join("\n"),
          stderr: "",
        };
      },
    });

    const res = await adapter.invoke(makeInvocation(ws.dir, ws.promptPath));
    assert.equal(res.ok, true);
    if (!res.ok) return;
    cleanupDir = path.dirname(res.value.transcriptPath);

    assert.equal(capturedEnv.OTEL_TRACES_EXPORTER, "otlp");
    assert.ok(res.value.executionFilePath);
    assert.equal(res.value.executionFileClean, true);
    const parsedExec = JSON.parse(
      readFileSync(res.value.executionFilePath, "utf8"),
    );
    assert.equal(Array.isArray(parsedExec), true);
    assert.equal(parsedExec.length, 3);

    assert.ok(res.value.logFile);
    assert.equal(statSync(res.value.logFile).mode & 0o777, 0o600);
    const legLog = JSON.parse(readFileSync(res.value.logFile, "utf8").trim());
    assert.equal(legLog.lane, "code-review");
    assert.equal(legLog.role, "reviews");
    assert.equal(legLog.usage.input_tokens, 500);
    assert.equal(legLog.usage.output_tokens, 120);
    assert.equal(legLog.usage.cache_read_input_tokens, 1000);
    assert.equal(legLog.usage.cache_creation_input_tokens, 50);
    assert.equal(legLog.total_cost_usd, 0.031);
    assert.equal(legLog.duration_ms, 4200);
    assert.equal(legLog.rate_limits.five_hour.utilization, 0.42);
    assert.deepEqual(res.value.modelsUsed, ["claude-sonnet-4-6"]);

    assert.ok(res.value.otelFile);
    assert.equal(existsSync(res.value.otelFile), true);
    assert.equal(statSync(res.value.otelFile).mode & 0o777, 0o600);

    assert.ok(res.value.sealedTranscriptPath);
    assert.ok(res.value.sealedOtelPath);
    const unsealedTranscript = zlib
      .gunzipSync(
        unsealLanePayload({
          sealed: readFileSync(res.value.sealedTranscriptPath),
          privateKey: keys.privateKey,
          rawPub: keys.rawPub,
          payloadName: TRANSCRIPT_PAYLOAD_NAME,
          runId: "1234567",
          jobId: "code-review-api-key",
        }),
      )
      .toString("utf8");
    assert.deepEqual(JSON.parse(unsealedTranscript), parsedExec);

    const unsealedOtel = zlib
      .gunzipSync(
        unsealLanePayload({
          sealed: readFileSync(res.value.sealedOtelPath),
          privateKey: keys.privateKey,
          rawPub: keys.rawPub,
          payloadName: TELEMETRY_PAYLOAD_NAME,
          runId: "1234567",
          jobId: "code-review-api-key",
        }),
      )
      .toString("utf8");
    assert.match(unsealedOtel, /"resourceSpans"/u);

    assert.equal(telemetryRecords.length, 1);
    assert.equal(telemetryRecords[0]?.artifacts?.otelFile, res.value.otelFile);
    assert.equal(telemetryRecords[0]?.artifacts?.logFile, res.value.logFile);
  } finally {
    if (cleanupDir) rmSync(cleanupDir, { recursive: true, force: true });
    ws.cleanup();
  }
});

test("Failed legs still preserve lane-resets, log-file, execution-file, and 403 non-handoff parity", async () => {
  const ws = makeTempWorkspace();
  const cleanupDirs: string[] = [];
  try {
    const limitRecords: AgentTelemetryRecord[] = [];
    const limitAdapter = resolveAgentAdapter({
      providerId: "claude",
      lane: "work-resolve",
      onTelemetry: (r) => limitRecords.push(r),
      runProcess: async () => ({
        exitCode: 1,
        stdout: [
          JSON.stringify({
            type: "rate_limit_event",
            rate_limit_info: {
              rateLimitType: "five_hour",
              utilization: 1.0,
              resetsAt: "2026-12-06T08:00:00Z",
              status: "rejected",
            },
          }),
          JSON.stringify({
            type: "result",
            is_error: true,
            api_error_status: 429,
            num_turns: 1,
            result: "rate_limit_error: usage limit reached",
          }),
        ].join("\n"),
        stderr: "",
      }),
    });
    const limitRes = await limitAdapter.invoke(
      makeInvocation(ws.dir, ws.promptPath),
    );
    assert.equal(limitRes.ok, false);
    if (!limitRes.ok) assert.equal(limitRes.error.code, "rate-limit");
    const limitRec = limitRecords[0];
    assert.equal(limitRec?.handoffReason, "limit-stop");
    assert.equal(limitRec?.artifacts?.resetsAt, "2026-12-06T08:00:00Z");
    assert.equal(limitRec?.turnsUsed, 1);
    assert.equal(limitRec?.artifacts?.executionFileClean, true);
    assert.ok(limitRec?.artifacts?.logFile);
    if (limitRec?.artifacts?.transcriptPath) {
      cleanupDirs.push(path.dirname(limitRec.artifacts.transcriptPath));
    }

    const forbiddenRecords: AgentTelemetryRecord[] = [];
    const forbiddenAdapter = resolveAgentAdapter({
      providerId: "claude",
      onTelemetry: (r) => forbiddenRecords.push(r),
      runProcess: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          type: "result",
          is_error: true,
          api_error_status: 403,
          result: "permission_error: forbidden",
        }),
        stderr: "",
      }),
    });
    const forbiddenRes = await forbiddenAdapter.invoke(
      makeInvocation(ws.dir, ws.promptPath),
    );
    assert.equal(forbiddenRes.ok, false);
    if (!forbiddenRes.ok) assert.equal(forbiddenRes.error.code, "auth");
    assert.equal(
      forbiddenRecords[0]?.handoffReason,
      undefined,
      "HTTP 403 permission_error must not hand off to another credential leg",
    );
    if (forbiddenRecords[0]?.artifacts?.transcriptPath) {
      cleanupDirs.push(
        path.dirname(forbiddenRecords[0].artifacts.transcriptPath),
      );
    }

    assert.equal(
      holdsCredential("leaked sk-ant-1234567890abcdef token", []),
      true,
    );
    assert.equal(
      holdsCredential("clean output text", ["my-secret-1234"]),
      false,
    );
    assert.throws(() => parseSealPublicKey("bad-key"), TranscriptSealError);
    assert.throws(
      () =>
        sealLanePayload({
          publicKey: generateTestSealKeypair().publicKeyLine,
          payloadName: TRANSCRIPT_PAYLOAD_NAME,
          data: Buffer.from("hi"),
          runId: "not-numeric",
          jobId: "ok",
        }),
      TranscriptSealError,
    );
  } finally {
    for (const dir of cleanupDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    ws.cleanup();
  }
});
