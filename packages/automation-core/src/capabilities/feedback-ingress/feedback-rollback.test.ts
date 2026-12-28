import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createHandlerFixture,
  createMemoryKv,
  VALID_PNG_BASE64,
} from "./feedback-ingress.fixture.ts";
import {
  CloudflareKvAttachmentStore,
  createFeedbackIngressHandler,
  createKvRateLimiter,
  type FeedbackIngressAuditEvent,
  GitHubRepoContentsAttachmentStore,
} from "./index.ts";

describe("feedback-ingress capability slice", () => {
  it("bounds rate limits and rolls back failed or partial attachment writes", async () => {
    const { nowMs, ghSink, secret, inviteToken, auditEvents } = await createHandlerFixture();
    const rollbackKv = createMemoryKv();
    const rollbackStore = new CloudflareKvAttachmentStore({ kv: rollbackKv, maxBytes: 1024 });
    let nextSubId = 0;
    const preservedAHandler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: ["https://demo.melodicsoftware.com"],
      sink: ghSink,
      attachmentStore: rollbackStore,
      hmacInvite: { secret },
      onEvent: () => {
        throw new Error("logger failure must not flip 201");
      },
      now: () => nowMs,
      createId: () => `fb-iso-${++nextSubId}`,
    });
    const okSubA = await preservedAHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: {
          origin: "https://demo.melodicsoftware.com",
          "x-feedback-token": inviteToken,
        },
        body: JSON.stringify({
          category: "bug",
          message: "Submission A succeeds",
          attachments: [
            { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(okSubA.status, 201);
    assert.equal(rollbackKv.store.size, 1);

    const failingSinkHandler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: ["https://demo.melodicsoftware.com"],
      sink: {
        name: "boom",
        async persist() {
          throw new Error("github 500");
        },
      },
      attachmentStore: rollbackStore,
      hmacInvite: { secret },
      onEvent: (event) => auditEvents.push(event),
      now: () => nowMs,
      createId: () => `fb-iso-${++nextSubId}`,
    });
    const badGateway = await failingSinkHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: {
          origin: "https://demo.melodicsoftware.com",
          "x-feedback-token": inviteToken,
        },
        body: JSON.stringify({
          category: "bug",
          message: "Trigger 502 rollback without harming A",
          attachments: [
            { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(badGateway.status, 502);
    assert.equal(badGateway.headers.get("cache-control"), "no-store");
    assert.equal(rollbackKv.store.size, 1);
    assert.ok(auditEvents.some((e) => e.kind === "sink_error"));

    const rejectingKvLimiter = createKvRateLimiter({
      kv: {
        async get() {
          throw new Error("kv read failed");
        },
        async put() {
          throw new Error("kv write failed");
        },
      },
      maxRequests: 1,
      windowMs: 60_000,
    });
    const throwingLimiterHandler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: ["https://demo.melodicsoftware.com"],
      sink: ghSink,
      hmacInvite: { secret },
      rateLimiter: rejectingKvLimiter,
      onEvent: (event) => auditEvents.push(event),
      now: () => nowMs,
    });
    const limiterDown = await throwingLimiterHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: {
          origin: "https://demo.melodicsoftware.com",
          "x-feedback-token": inviteToken,
        },
        body: JSON.stringify({ category: "bug", message: "Limiter failure" }),
      }),
    );
    assert.equal(limiterDown.status, 503);
    assert.equal(limiterDown.headers.get("retry-after"), "60");
    assert.equal(
      limiterDown.headers.get("access-control-allow-origin"),
      "https://demo.melodicsoftware.com",
    );
    assert.ok(auditEvents.some((e) => e.kind === "rate_limit_error"));
    let kvCallCount = 0;
    const hungKv = {
      get: async () => {
        kvCallCount += 1;
        if (kvCallCount === 1) {
          return await new Promise<string | null>(() => {});
        }
        return "0";
      },
      put: async () => {},
    };
    const boundedLimiter = createKvRateLimiter({
      kv: hungKv,
      maxRequests: 5,
      windowMs: 60_000,
      queueTimeoutMs: 25,
    });
    void boundedLimiter.checkAndConsume("user-hung", nowMs);
    const unblockedDecision = await boundedLimiter.checkAndConsume("user-hung", nowMs);
    assert.equal(unblockedDecision.allowed, true);

    const strictWriteKvData = new Map<string, string>();
    const strictWriteLastPutMs = new Map<string, number>();
    let strictClockMs = nowMs;
    const strictKv = {
      get: async (key: string) => strictWriteKvData.get(key) ?? null,
      put: async (key: string, value: string | ArrayBuffer | Uint8Array) => {
        const last = strictWriteLastPutMs.get(key);
        if (last !== undefined && strictClockMs - last < 1_000) {
          throw new Error("KV 429: same-key write limit exceeded");
        }
        strictWriteLastPutMs.set(key, strictClockMs);
        strictWriteKvData.set(key, String(value));
      },
    };
    const strictLimiter = createKvRateLimiter({
      kv: strictKv,
      maxRequests: 5,
      windowMs: 60_000,
    });
    const strictHandler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: ["https://demo.melodicsoftware.com"],
      sink: ghSink,
      hmacInvite: { secret, expectedRepo: "acme/demo" },
      rateLimiter: strictLimiter,
      now: () => strictClockMs,
    });
    const badFirst = await strictHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://demo.melodicsoftware.com", "x-feedback-token": inviteToken },
        body: JSON.stringify({ category: "invalid", message: "typo" }),
      }),
    );
    assert.equal(badFirst.status, 400);
    strictClockMs += 100;
    const goodSecond = await strictHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://demo.melodicsoftware.com", "x-feedback-token": inviteToken },
        body: JSON.stringify({ category: "bug", message: "Fixed request 100ms later" }),
      }),
    );
    assert.equal(goodSecond.status, 201);
    strictClockMs += 1_100;
    const thirdReconcile = await strictLimiter.checkAndConsume(
      "hmac-invite:reviewer-1",
      strictClockMs,
    );
    assert.equal(thirdReconcile.allowed, true);
    assert.equal(thirdReconcile.remaining, 2);

    const seenContentsPaths = new Set<string>();
    const dupContentsStore = new GitHubRepoContentsAttachmentStore({
      repository: "acme/demo",
      token: "ghs_test",
      fetchImpl: async (url) => {
        if (seenContentsPaths.has(url)) {
          return new Response("422 duplicate path", { status: 422 });
        }
        seenContentsPaths.add(url);
        return new Response(JSON.stringify({ content: { html_url: url } }), { status: 201 });
      },
    });
    const dupHandler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: ["https://demo.melodicsoftware.com"],
      sink: ghSink,
      attachmentStore: dupContentsStore,
      hmacInvite: { secret, expectedRepo: "acme/demo" },
      now: () => nowMs,
      createId: () => "fb-dup-img",
    });
    const dupRes = await dupHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://demo.melodicsoftware.com", "x-feedback-token": inviteToken },
        body: JSON.stringify({
          category: "bug",
          message: "Two identical screenshots",
          attachments: [
            { filename: "a.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
            { filename: "b.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(dupRes.status, 201);
    assert.equal(seenContentsPaths.size, 2);

    const failEvents: FeedbackIngressAuditEvent[] = [];
    const partialKv = createMemoryKv();
    let putCount = 0;
    const partialStore = {
      name: "partial-kv",
      async put(input: Parameters<CloudflareKvAttachmentStore["put"]>[0]) {
        putCount += 1;
        if (putCount === 2) throw new Error("second put failed");
        const key = `partial/${input.submissionId}-${putCount}.png`;
        await partialKv.put(key, input.attachment.bytes);
        return {
          id: `${input.submissionId}:${putCount}`,
          storage: "partial-kv",
          key,
          filename: input.attachment.filename,
          mimeType: input.attachment.mimeType,
          sizeBytes: input.attachment.sizeBytes,
          sha256: "b".repeat(64),
        };
      },
      async delete(key: string) {
        await partialKv.delete(key);
      },
    };
    const partialHandler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: ["https://demo.melodicsoftware.com"],
      sink: ghSink,
      attachmentStore: partialStore,
      hmacInvite: { secret, expectedRepo: "acme/demo" },
      onEvent: (event) => {
        failEvents.push(event);
      },
      now: () => nowMs,
      createId: () => "fb-partial",
    });
    const partialRes = await partialHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://demo.melodicsoftware.com", "x-feedback-token": inviteToken },
        body: JSON.stringify({
          category: "bug",
          message: "Second attachment fails",
          attachments: [
            { filename: "1.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
            { filename: "2.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(partialRes.status, 502);
    assert.equal(partialKv.store.size, 0);
    assert.ok(
      failEvents.some((e) => e.kind === "attachment_error" && e.submissionId === "fb-partial"),
    );

    const orphanEvents: FeedbackIngressAuditEvent[] = [];
    const noDeleteStore = {
      name: "no-delete",
      async put(input: Parameters<CloudflareKvAttachmentStore["put"]>[0]) {
        return {
          id: `${input.submissionId}:1`,
          storage: "no-delete",
          key: `orphan/${input.submissionId}.png`,
          filename: input.attachment.filename,
          mimeType: input.attachment.mimeType,
          sizeBytes: input.attachment.sizeBytes,
          sha256: "c".repeat(64),
        };
      },
    };
    const orphanHandler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: ["https://demo.melodicsoftware.com"],
      sink: {
        name: "failing",
        persist: async () => {
          throw new Error("sink down");
        },
      },
      attachmentStore: noDeleteStore,
      hmacInvite: { secret, expectedRepo: "acme/demo" },
      onEvent: (event) => {
        orphanEvents.push(event);
      },
      now: () => nowMs,
      createId: () => "fb-orphan",
    });
    const orphanRes = await orphanHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://demo.melodicsoftware.com", "x-feedback-token": inviteToken },
        body: JSON.stringify({
          category: "bug",
          message: "Orphan audit path",
          attachments: [
            { filename: "1.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(orphanRes.status, 502);
    assert.ok(
      orphanEvents.some(
        (e) =>
          e.kind === "attachment_orphaned" &&
          e.submissionId === "fb-orphan" &&
          e.reason?.includes("orphan/fb-orphan.png"),
      ),
    );
  });
});
