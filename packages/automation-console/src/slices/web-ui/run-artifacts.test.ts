import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  handleRunArtifactsRoute,
  parseValidRunId,
  RUN_ID_PATTERN,
} from "./run-artifacts-route.ts";

function startArtifactsServer(options: {
  readonly runArtifactsDir?: string;
  readonly lifecycleEventsPath?: string;
  readonly maxTranscriptBytes?: number;
  readonly maxTranscriptLines?: number;
}) {
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    const resp = handleRunArtifactsRoute(pathname, options);
    const status = resp?.status ?? 404;
    const body = JSON.stringify(resp?.body ?? { error: "Not Found" });
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  });
  return new Promise<{
    readonly url: string;
    readonly close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind artifacts test server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

test("parseValidRunId enforces strict RUN_ID_PATTERN and rejects traversal payloads", () => {
  assert.equal(parseValidRunId("run-123.abc_1"), "run-123.abc_1");
  assert.equal(RUN_ID_PATTERN.test("run-123.abc_1"), true);
  for (const invalid of [
    ".",
    "..",
    "../etc",
    "..%2f..%2fetc",
    "%2e%2e",
    "-leading-dash",
    ".leading-dot",
    "bad space",
    "foo%00bar",
    "a".repeat(129),
    "bad%ZZ",
  ]) {
    assert.equal(parseValidRunId(invalid), null, `should reject ${invalid}`);
  }
});

test("run-artifacts routes return 400 on invalid IDs, 404 on missing runs, and 403 on symlink traversal", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "run-artifacts-sec-"));
  const artifactsDir = path.join(root, "artifacts");
  const outsideDir = path.join(root, "outside");
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(
    path.join(outsideDir, "run-result.v1.json"),
    JSON.stringify({ secret: "should-never-be-read" }),
  );
  symlinkSync(outsideDir, path.join(artifactsDir, "escape-dir"));

  const innerEscape = path.join(artifactsDir, "inner-escape");
  mkdirSync(innerEscape, { recursive: true });
  symlinkSync(
    path.join(outsideDir, "run-result.v1.json"),
    path.join(innerEscape, "run-result.v1.json"),
  );

  const srv = await startArtifactsServer({ runArtifactsDir: artifactsDir });
  const rawGetStatus = (reqPath: string) =>
    new Promise<number>((resolve, reject) => {
      const parsed = new URL(srv.url);
      const req = http.request(
        {
          host: "127.0.0.1",
          port: Number(parsed.port),
          path: reqPath,
          method: "GET",
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
  try {
    for (const badPath of [
      "/api/runs/..%2foutside/result",
      "/api/runs/%2e%2e/transcript",
      "/api/runs/../outside/transcript",
      "/api/runs/-bad/result",
      "/api/runs/foo%00bar/result",
    ]) {
      const status = await rawGetStatus(badPath);
      assert.equal(status, 400, `expected 400 for ${badPath}`);
    }

    const missingTx = await fetch(
      `${srv.url}/api/runs/nonexistent-99/transcript`,
    );
    assert.equal(missingTx.status, 404);
    const missingRes = await fetch(`${srv.url}/api/runs/nonexistent-99/result`);
    assert.equal(missingRes.status, 404);

    const escapeDirRes = await fetch(`${srv.url}/api/runs/escape-dir/result`);
    assert.equal(escapeDirRes.status, 403);

    const innerEscapeRes = await fetch(
      `${srv.url}/api/runs/inner-escape/result`,
    );
    assert.equal(innerEscapeRes.status, 403);

    const listRes = await fetch(`${srv.url}/api/runs`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(
      listJson.runs.some((r: { runId: string }) => r.runId === "escape-dir"),
      false,
    );
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("GET /api/runs, /transcript, and /result preserve canonical fields, bound transcripts, and scrub secrets", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "run-artifacts-ok-"));
  const artifactsDir = path.join(root, "artifacts");
  const runDir = path.join(artifactsDir, "run-901");
  const lifecyclePath = path.join(root, "lifecycle-event.v1.jsonl");
  mkdirSync(runDir, { recursive: true });

  writeFileSync(
    path.join(runDir, "run-result.v1.json"),
    JSON.stringify({
      schemaVersion: 1,
      runId: "run-901",
      stage: "code-review",
      status: "pass",
      harness: "claude-code",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      routing: {
        workType: "review",
        capabilityTier: "balanced",
        enforcement: "catalog-enforced",
      },
      stopReason: "completed",
      usage: {
        inputTokens: 4500,
        outputTokens: 600,
        cacheReadTokens: 2000,
        cacheWriteTokens: 100,
        reasoningTokens: 0,
        contextWindowTokens: 200_000,
      },
      cost: { amountUsd: 0.09, source: "cli-reported" },
      durationMs: 12_345,
      turnsUsed: 3,
      recordedAt: "2026-12-16T01:00:00Z",
      judgeProvenance: {
        catalogSha: "a".repeat(40),
        resolvedModelId: "claude-sonnet-4-6",
        rubricHash: "b".repeat(64),
      },
      harnessProblems: ["warn with leaked ghp_problemToken12345"],
      discloseLimits: { maxTurns: false, notice: "Bearer secretNotice9999" },
      workItemRef: {
        provider: "github",
        id: "42",
        url: "https://github.com/acme/web/issues/42",
      },
      changeRef: {
        provider: "github",
        id: "77",
        url: "https://github.com/acme/web/pull/77",
        headSha: "c".repeat(40),
      },
      delivery: { outcome: "success", headSha: "c".repeat(40) },
      recovery: {
        incidentDetectedAt: "2026-12-16T00:10:00Z",
        restoredAt: "2026-12-16T00:20:00Z",
      },
      rework: { revisionCount: 1, unblockRounds: 0, reverted: false },
      apiKey: "sk-ant-shouldNotLeak9999",
    }),
  );

  writeFileSync(
    path.join(runDir, "canonical-transcript.v1.jsonl"),
    `${[
      JSON.stringify({
        schemaVersion: 1,
        sequence: 0,
        timestamp: "2026-12-16T00:59:00Z",
        kind: "session.start",
        harness: "claude-code",
        text: "Starting with token github_pat_secretTranscript9999",
      }),
      JSON.stringify({
        schemaVersion: 1,
        sequence: 1,
        timestamp: "2026-12-16T00:59:10Z",
        kind: "turn.assistant",
        harness: "claude-code",
        text: "Calling API using AIzaSySecretGoogleKey123456",
      }),
      JSON.stringify({
        schemaVersion: 1,
        sequence: 2,
        timestamp: "2026-12-16T00:59:20Z",
        kind: "session.result",
        harness: "claude-code",
        text: "Done",
      }),
    ].join("\n")}\n`,
  );

  writeFileSync(
    lifecyclePath,
    `${JSON.stringify({
      schemaVersion: 1,
      eventId: "ev-901",
      eventType: "stage.completed",
      timestamp: "2026-12-16T01:00:00Z",
      traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
      repository: "acme/web",
      stage: "code-review",
      status: "completed",
      workItemRef: {
        provider: "github",
        id: "42",
        url: "https://github.com/acme/web/issues/42",
      },
      runRef: {
        id: "run-901",
        url: "https://github.com/acme/web/actions/runs/901",
        runner: "self-hosted",
        attempt: 1,
      },
      deepLinks: [],
      dispatchMetadata: { token: "secretDispatchToken" },
    })}\n`,
  );

  const srv = await startArtifactsServer({
    runArtifactsDir: artifactsDir,
    lifecycleEventsPath: lifecyclePath,
    maxTranscriptLines: 2,
  });
  try {
    const listRes = await fetch(`${srv.url}/api/runs`);
    assert.equal(listRes.status, 200);
    const list = await listRes.json();
    assert.equal(list.schemaVersion, 1);
    assert.equal(list.runs.length, 1);
    assert.equal(list.runs[0].runId, "run-901");
    assert.equal(list.runs[0].hasResult, true);
    assert.equal(list.runs[0].hasTranscript, true);
    assert.equal(list.runs[0].eventCount, 1);

    const txRes = await fetch(`${srv.url}/api/runs/run-901/transcript`);
    assert.equal(txRes.status, 200);
    const tx = await txRes.json();
    assert.equal(tx.truncated, true);
    assert.equal(tx.transcript.length, 2);
    assert.equal(tx.lifecycleEvents.length, 1);
    const txSerialized = JSON.stringify(tx);
    assert.equal(
      txSerialized.includes("github_pat_secretTranscript9999"),
      false,
    );
    assert.equal(txSerialized.includes("AIzaSySecretGoogleKey123456"), false);
    assert.equal(txSerialized.includes("secretDispatchToken"), false);

    const resResp = await fetch(`${srv.url}/api/runs/run-901/result`);
    assert.equal(resResp.status, 200);
    const resJson = await resResp.json();
    assert.equal(resJson.result.usage.inputTokens, 4500);
    assert.equal(resJson.result.cost.amountUsd, 0.09);
    assert.equal(resJson.result.delivery.outcome, "success");
    assert.equal(resJson.result.recovery.restoredAt, "2026-12-16T00:20:00Z");
    assert.equal(resJson.result.rework.revisionCount, 1);
    assert.equal(
      resJson.result.judgeProvenance.resolvedModelId,
      "claude-sonnet-4-6",
    );
    assert.equal(resJson.result.workItemRef.id, "42");
    assert.equal(resJson.result.changeRef.id, "77");
    assert.equal(resJson.result.apiKey, "[REDACTED]");
    const resSerialized = JSON.stringify(resJson);
    assert.equal(resSerialized.includes("ghp_problemToken12345"), false);
    assert.equal(resSerialized.includes("secretNotice9999"), false);
    assert.equal(resSerialized.includes("sk-ant-shouldNotLeak9999"), false);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("GET /api/runs lists many lifecycle runs linearly without rereading the lifecycle file per run", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "run-artifacts-scale-"));
  const eventsPath = path.join(root, "lifecycle-event.v1.jsonl");
  const lines: string[] = [];
  for (let i = 1; i <= 250; i += 1) {
    lines.push(
      JSON.stringify({
        schemaVersion: 1,
        eventId: `scale-${i}`,
        eventType: "stage.completed",
        timestamp: `2026-12-16T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
        repository: "acme/web",
        stage: "work",
        status: "completed",
        runRef: { id: `run-${i}`, runner: "github-actions", attempt: 1 },
      }),
    );
  }
  writeFileSync(eventsPath, `${lines.join("\n")}\n`);
  const srv = await startArtifactsServer({ lifecycleEventsPath: eventsPath });
  try {
    const startMs = performance.now();
    const res = await fetch(`${srv.url}/api/runs`);
    const elapsedMs = performance.now() - startMs;
    assert.equal(res.status, 200);
    const payload = (await res.json()) as {
      readonly runs: readonly { readonly runId: string }[];
    };
    assert.equal(payload.runs.length, 200);
    assert.ok(elapsedMs < 2000, `expected fast listing, took ${elapsedMs}ms`);
  } finally {
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});
