import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CONSOLE_CLIENT_SCRIPT } from "./console-client.ts";
import {
  REDACTED_VALUE,
  scrubSecrets,
  scrubSecretText,
} from "./secret-scrub.ts";
import {
  createSseEventHub,
  MAX_EVENT_RING_BUFFER,
  MAX_SSE_SUBSCRIBERS,
} from "./sse-events.ts";

function startHubServer(hub: ReturnType<typeof createSseEventHub>): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && pathname === "/api/events") {
      hub.handleRequest(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind test SSE server"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((done) => {
            hub.close();
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

async function readChunksUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (!predicate(buf)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for SSE chunk. Received:\n${buf}`);
    }
    const next = await Promise.race([
      reader.read(),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("SSE read timeout")), remaining),
      ),
    ]);
    if (next.done) break;
    buf += decoder.decode(next.value, { stream: true });
  }
  return buf;
}

test("scrubSecrets redacts tokens and credential keys while preserving telemetry metrics", () => {
  const awsExampleKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  const sampleText = `ghp_secretToken1234 github_pat_abc12345 Bearer myJwtToken.123.456 Basic dXNlcjpwYXNz sk-ant-secretKey9876 AIzaSyDummyKeyValue123456 ${awsExampleKey}`;
  const scrubbedText = scrubSecretText(sampleText);
  for (const leaked of [
    "ghp_secretToken1234",
    "github_pat_abc12345",
    "myJwtToken.123.456",
    "dXNlcjpwYXNz",
    "sk-ant-secretKey9876",
    "AIzaSyDummyKeyValue123456",
    awsExampleKey,
  ]) {
    assert.equal(scrubbedText.includes(leaked), false, `leaked ${leaked}`);
  }
  assert.match(scrubbedText, /Bearer \[REDACTED\]/u);
  assert.match(scrubbedText, /Basic \[REDACTED\]/u);

  const payload = scrubSecrets({
    token: "raw-token-val",
    secret: "raw-secret-val",
    password: "pw",
    authorization: "Bearer abcdef123456",
    apiKey: "key-1234",
    credentialValue: "cred-val",
    tokenSource: "env",
    usage: { inputTokens: 1200, outputTokens: 300 },
    nested: { message: "found gho_leakValue9999 in logs" },
  });
  assert.equal(payload.token, REDACTED_VALUE);
  assert.equal(payload.secret, REDACTED_VALUE);
  assert.equal(payload.password, REDACTED_VALUE);
  assert.equal(payload.authorization, REDACTED_VALUE);
  assert.equal(payload.apiKey, REDACTED_VALUE);
  assert.equal(payload.credentialValue, REDACTED_VALUE);
  assert.equal(payload.tokenSource, "env");
  assert.equal(payload.usage.inputTokens, 1200);
  assert.equal(payload.nested.message, `found ${REDACTED_VALUE} in logs`);
});

test("SSE hub emits required headers, heartbeats, scrubbed live events, and tailed lifecycle JSONL", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sse-events-test-"));
  const eventsPath = path.join(dir, "lifecycle-event.v1.jsonl");
  writeFileSync(
    eventsPath,
    `${JSON.stringify({
      schemaVersion: 1,
      eventId: "boot-1",
      eventType: "stage.started",
      timestamp: "2026-12-16T00:00:00Z",
      repository: "acme/web",
      stage: "work",
      status: "running",
    })}\n`,
  );

  const hub = createSseEventHub({
    lifecycleEventsPath: eventsPath,
    heartbeatIntervalMs: 40,
    tailPollIntervalMs: 40,
  });
  const srv = await startHubServer(hub);
  const abortCtrl = new AbortController();
  try {
    const res = await fetch(`${srv.url}/api/events`, {
      signal: abortCtrl.signal,
    });
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("content-type"),
      "text/event-stream; charset=utf-8",
    );
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.equal(res.headers.get("connection"), "keep-alive");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-accel-buffering"), "no");
    assert.ok(res.body);

    const reader = res.body.getReader();
    hub.publishEvent({
      schemaVersion: 1,
      eventId: "live-1",
      eventType: "stage.progressed",
      timestamp: "2026-12-16T00:00:01Z",
      repository: "acme/web",
      stage: "work",
      status: "running",
      apiKey: "sk-live-secret9999",
      note: "token ghp_secretLive9999",
    });

    const tailedLine = JSON.stringify({
      schemaVersion: 1,
      eventId: "tail-2",
      eventType: "stage.completed",
      timestamp: "2026-12-16T00:00:02Z",
      repository: "acme/web",
      stage: "work",
      status: "completed",
      authorization: "Bearer hiddenBearerToken1234",
    });
    appendFileSync(eventsPath, tailedLine.slice(0, 20));
    hub.pollNow();
    appendFileSync(eventsPath, `${tailedLine.slice(20)}\n`);
    hub.pollNow();

    const text = await readChunksUntil(
      reader,
      (buf) =>
        buf.includes(": heartbeat ") &&
        buf.includes("id: live-1") &&
        buf.includes("id: tail-2"),
    );
    assert.match(text, /: connected /u);
    assert.match(text, /: heartbeat /u);
    assert.match(text, /event: stage\.progressed/u);
    assert.match(text, /event: stage\.completed/u);
    assert.equal(text.includes("sk-live-secret9999"), false);
    assert.equal(text.includes("ghp_secretLive9999"), false);
    assert.equal(text.includes("hiddenBearerToken1234"), false);
    assert.match(text, /\[REDACTED\]/u);
    await reader.cancel();
  } finally {
    abortCtrl.abort();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SSE hub enforces Last-Event-ID replay from bounded 200-event ring buffer and 32-subscriber cap", async () => {
  assert.equal(MAX_SSE_SUBSCRIBERS, 32);
  assert.equal(MAX_EVENT_RING_BUFFER, 200);

  const hub = createSseEventHub({ heartbeatIntervalMs: 0 });
  for (let i = 1; i <= 205; i += 1) {
    hub.publishEvent({
      schemaVersion: 1,
      eventId: `evt-${i}`,
      eventType: "stage.progressed",
      timestamp: "2026-12-16T00:00:00Z",
      repository: "acme/web",
      stage: "work",
      status: "running",
    });
  }
  assert.equal(hub.getBufferedEvents().length, 200);
  assert.equal(hub.getBufferedEvents()[0]?.id, "evt-6");

  const srv = await startHubServer(hub);
  const controllers: AbortController[] = [];
  try {
    const replayCtrl = new AbortController();
    controllers.push(replayCtrl);
    const replayRes = await fetch(`${srv.url}/api/events`, {
      headers: { "Last-Event-ID": "evt-203" },
      signal: replayCtrl.signal,
    });
    assert.equal(replayRes.status, 200);
    assert.ok(replayRes.body);
    const replayReader = replayRes.body.getReader();
    const replayed = await readChunksUntil(replayReader, (buf) =>
      buf.includes("id: evt-205"),
    );
    assert.match(replayed, /id: evt-204/u);
    assert.match(replayed, /id: evt-205/u);
    assert.equal(replayed.includes("id: evt-203\n"), false);
    await replayReader.cancel();
    replayCtrl.abort();

    await new Promise((r) => setTimeout(r, 30));

    for (let i = 0; i < MAX_SSE_SUBSCRIBERS; i += 1) {
      const ac = new AbortController();
      controllers.push(ac);
      const r = await fetch(`${srv.url}/api/events`, { signal: ac.signal });
      assert.equal(r.status, 200);
      await r.body?.getReader().read();
    }
    assert.equal(hub.getSubscriberCount(), MAX_SSE_SUBSCRIBERS);

    const overflow = await fetch(`${srv.url}/api/events`);
    assert.equal(overflow.status, 503);
    assert.equal(overflow.headers.get("retry-after"), "5");

    controllers.pop()?.abort();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(hub.getSubscriberCount(), MAX_SSE_SUBSCRIBERS - 1);

    const replacementCtrl = new AbortController();
    controllers.push(replacementCtrl);
    const okAgain = await fetch(`${srv.url}/api/events`, {
      signal: replacementCtrl.signal,
    });
    assert.equal(okAgain.status, 200);
  } finally {
    for (const ac of controllers) ac.abort();
    await srv.close();
    assert.equal(hub.getSubscriberCount(), 0);
  }
});

test("SSE tailer resets offset and partial line when file is replaced with an equal-sized file", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sse-rotate-"));
  const eventsPath = path.join(dir, "lifecycle-event.v1.jsonl");
  const rotatedPath = path.join(dir, "lifecycle-event.v1.jsonl.1");
  const nextPath = path.join(dir, "lifecycle-event.v1.jsonl.next");
  try {
    const firstEvent = `${JSON.stringify({
      schemaVersion: 1,
      eventId: "rot-1",
      eventType: "stage.started",
      timestamp: "2026-12-16T00:00:00Z",
      repository: "acme/web",
      stage: "work",
      status: "running",
    })}\n`;
    const secondEvent = `${JSON.stringify({
      schemaVersion: 1,
      eventId: "rot-2",
      eventType: "stage.started",
      timestamp: "2026-12-16T00:00:01Z",
      repository: "acme/web",
      stage: "work",
      status: "running",
    })}\n`;
    assert.equal(Buffer.byteLength(firstEvent), Buffer.byteLength(secondEvent));
    writeFileSync(eventsPath, `${firstEvent}{"partial":`);
    const hub = createSseEventHub({
      lifecycleEventsPath: eventsPath,
      heartbeatIntervalMs: 0,
      tailPollIntervalMs: 0,
    });
    try {
      assert.deepEqual(
        hub.getBufferedEvents().map((e) => e.id),
        ["rot-1"],
      );
      renameSync(eventsPath, rotatedPath);
      writeFileSync(nextPath, secondEvent);
      renameSync(nextPath, eventsPath);
      hub.pollNow();
      assert.deepEqual(
        hub.getBufferedEvents().map((e) => e.id),
        ["rot-1", "rot-2"],
      );
    } finally {
      hub.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("console client script parses cleanly and contains EventSource('/api/events') with zero NaN/undefined/em-dash", () => {
  assert.match(CONSOLE_CLIENT_SCRIPT, /EventSource\('\/api\/events'\)/u);
  assert.doesNotMatch(CONSOLE_CLIENT_SCRIPT, /\bNaN\b/u);
  assert.doesNotMatch(CONSOLE_CLIENT_SCRIPT, /\bundefined\b/u);
  assert.doesNotMatch(CONSOLE_CLIENT_SCRIPT, /\u2014/u);
  assert.doesNotThrow(() => new Function(CONSOLE_CLIENT_SCRIPT));
});
