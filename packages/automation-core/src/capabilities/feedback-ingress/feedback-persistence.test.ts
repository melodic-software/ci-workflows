import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TEXT_NAMES } from "../../shared/text-rules/text-rules.fixture.ts";
import {
  createHandlerFixture,
  createMemoryFs,
  createMemoryKv,
  VALID_PNG_BASE64,
} from "./feedback-ingress.fixture.ts";
import {
  CloudflareKvAttachmentStore,
  computeMaxRequestBodyBytes,
  createCompositeRateLimiter,
  createFeedbackIngressHandler,
  createKvRateLimiter,
  createMemoryRateLimiter,
  FEEDBACK_UNTRUSTED_DATA_BANNER,
  GitHubIssueSink,
  GitHubRepoContentsAttachmentStore,
  LocalFileAttachmentStore,
  LocalJsonlSink,
  signHmacInviteToken,
} from "./index.ts";

describe("feedback-ingress capability slice", () => {
  it("persists via GitHubIssueSink, LocalJsonlSink, KV, GitHub contents, and LocalFile stores, and enforces HTTP handler guardrails", async () => {
    const { nowMs, nowSec, ghCalls, mockGhFetch, ghSink, secret, inviteToken, auditEvents } =
      await createHandlerFixture();
    const kv = createMemoryKv();
    const fsPort = createMemoryFs();
    const kvStore = new CloudflareKvAttachmentStore({ kv, maxBytes: 1024 });
    const ghStore = new GitHubRepoContentsAttachmentStore({
      repository: "acme/demo",
      token: "ghs_test",
      fetchImpl: mockGhFetch,
    });
    const localStore = new LocalFileAttachmentStore({ baseDir: "/tmp/feedback/att", fs: fsPort });
    const localSink = new LocalJsonlSink({ baseDir: "/tmp/feedback", fs: fsPort });
    const sampleAttachment = {
      submissionId: "fb-99",
      submittedAt: new Date(nowMs).toISOString(),
      attachment: {
        filename: "shot.png",
        mimeType: "image/png" as const,
        bytes: Buffer.from(VALID_PNG_BASE64, "base64"),
        sizeBytes: 12,
        extension: "png" as const,
      },
    };
    const kvStored = await kvStore.put(sampleAttachment);
    const ghStored = await ghStore.put(sampleAttachment);
    const localStored = await localStore.put(sampleAttachment);
    assert.equal(kvStored.storage, "cloudflare-kv");
    assert.equal(ghStored.storage, "github-repo-contents");
    assert.equal(localStored.storage, "local-file");
    assert.equal(fsPort.files.has(`/tmp/feedback/att/${localStored.key}`), true);
    assert.equal(fsPort.files.has(`/tmp/feedback/att/${localStored.key}.meta.json`), true);

    const scopedTargetToken = await signHmacInviteToken(
      {
        sub: "reviewer-2",
        exp: nowSec + 600,
        repo: "acme/demo",
        scope: "feedback",
        targetNumber: 42,
      },
      secret,
    );
    const rlKv = createMemoryKv();
    const kvLimiter = createKvRateLimiter({ kv: rlKv, maxRequests: 1, windowMs: 60_000 });
    const concurrentKv = createKvRateLimiter({
      kv: createMemoryKv(),
      maxRequests: 1,
      windowMs: 60_000,
    });
    const concurrentDecisions = await Promise.all(
      Array.from({ length: 20 }, () => concurrentKv.checkAndConsume("race-user", nowMs)),
    );
    assert.equal(concurrentDecisions.filter((d) => d.allowed).length, 1);
    assert.equal(concurrentDecisions.filter((d) => !d.allowed).length, 19);

    const memLimiter = createMemoryRateLimiter({ maxRequests: 2, windowMs: 60_000 });
    const composite = createCompositeRateLimiter([memLimiter]);
    assert.equal((await composite.checkAndConsume("id1", nowMs)).allowed, true);
    assert.equal((await composite.checkAndConsume("id1", nowMs)).allowed, true);
    assert.equal((await composite.checkAndConsume("id1", nowMs)).allowed, false);
    assert.ok(computeMaxRequestBodyBytes(2 * 1024 * 1024, 3) > 8 * 1024 * 1024);

    const handler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: [
        "*",
        "https://*.workers.dev",
        "https://*.pages.dev",
        "https://*.vercel.app",
        "https://*.netlify.app",
        "https://*.github.io",
        "https://demo.melodicsoftware.com",
        "https://*-melodic-previews-public.acctsub.workers.dev",
      ],
      sink: ghSink,
      attachmentStore: kvStore,
      hmacInvite: { secret },
      rateLimiter: kvLimiter,
      onEvent: (event) => auditEvents.push(event),
      now: () => nowMs,
      createId: () => "fb-e2e-1",
    });

    for (const badMultiTenantOrigin of [
      "https://evil.example",
      "https://evil.acctsub.workers.dev",
      "https://attacker.pages.dev",
      "https://attacker.vercel.app",
      "https://attacker.netlify.app",
      "https://attacker.github.io",
    ]) {
      const blocked = await handler(
        new Request("https://ingress.example/feedback", {
          method: "OPTIONS",
          headers: { origin: badMultiTenantOrigin },
        }),
      );
      assert.equal(blocked.status, 403);
    }

    const forbiddenTarget = await handler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: {
          origin: "https://demo.melodicsoftware.com",
          "x-feedback-token": scopedTargetToken,
        },
        body: JSON.stringify({ category: "bug", message: "Wrong issue", targetNumber: "99" }),
      }),
    );
    assert.equal(forbiddenTarget.status, 403);
    assert.ok(auditEvents.some((e) => e.kind === "target_denied"));

    const goodWildcardPreflight = await handler(
      new Request("https://ingress.example/feedback", {
        method: "OPTIONS",
        headers: { origin: "https://pr-42-melodic-previews-public.acctsub.workers.dev" },
      }),
    );
    assert.equal(goodWildcardPreflight.status, 204);
    assert.equal(goodWildcardPreflight.headers.get("access-control-allow-credentials"), "true");
    assert.equal(
      goodWildcardPreflight.headers.get("access-control-allow-origin"),
      "https://pr-42-melodic-previews-public.acctsub.workers.dev",
    );

    const health = await handler(new Request("https://ingress.example/health", { method: "GET" }));
    assert.equal(health.status, 200);

    const unauth = await handler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://demo.melodicsoftware.com" },
        body: JSON.stringify({ category: "bug", message: "No auth" }),
      }),
    );
    assert.equal(unauth.status, 401);

    const created = await handler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: {
          origin: "https://pr-42-melodic-previews-public.acctsub.workers.dev",
          "x-feedback-token": inviteToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          category: "bug",
          message: "Broken button on mobile",
          attachments: [
            { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("access-control-allow-credentials"), "true");

    const createdJson = (await created.json()) as {
      readonly ok: boolean;
      readonly attachmentsCount: number;
    };
    assert.equal(createdJson.ok, true);
    assert.equal(createdJson.attachmentsCount, 1);

    const issuePost = ghCalls.find((call) => call.url.endsWith("/issues"));
    assert.ok(issuePost);
    const issueBody = issuePost.body as {
      readonly labels: readonly string[];
      readonly body: string;
    };
    assert.equal(issueBody.labels.includes("agent-ready"), false);
    assert.equal(issueBody.labels.includes("run:implement"), false);
    assert.match(
      issueBody.body,
      /^<!-- [^\n]+ -->\n\n## Summary\n\n.+\n\n## Motivation\n\n.+\n\n## Context\n\n> \[!CAUTION\]/u,
    );
    assert.ok(issueBody.body.includes(FEEDBACK_UNTRUSTED_DATA_BANNER));

    const throttled = await handler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://demo.melodicsoftware.com", "x-feedback-token": inviteToken },
        body: JSON.stringify({ category: "bug", message: "Second request hits rate limit" }),
      }),
    );
    assert.equal(throttled.status, 429);
    assert.ok(throttled.headers.get("retry-after"));

    const tinyHandler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: ["https://demo.melodicsoftware.com"],
      sink: ghSink,
      hmacInvite: { secret, expectedRepo: "acme/demo" },
      maxRequestBodyBytes: 64,
      now: () => nowMs,
    });
    const tooLarge = await tinyHandler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://demo.melodicsoftware.com", "x-feedback-token": inviteToken },
        body: JSON.stringify({ category: "bug", message: "x".repeat(200) }),
      }),
    );
    assert.equal(tooLarge.status, 413);

    const localRes = await localSink.persist({
      schemaVersion: 1,
      id: "fb-local-1",
      submittedAt: new Date(nowMs).toISOString(),
      actor: "reviewer-1",
      authMethod: "hmac-invite",
      repository: "acme/demo",
      targetNumber: null,
      category: "idea",
      decision: null,
      message: "Append only record",
      pagePath: "/",
      viewport: "",
      pins: [],
      attachments: [localStored],
      redactionCount: 0,
    });
    assert.equal(localRes.sink, "local-jsonl");
    assert.match(fsPort.appended.get("/tmp/feedback/feedback.jsonl") ?? "", /"id":"fb-local-1"/u);

    const truncatedSink = new GitHubIssueSink({
      readIssueRules: async () => TEXT_NAMES.issue,
      repository: "acme/demo",
      token: "ghs_test",
      fetchImpl: async () => new Response("truncated-not-json", { status: 201 }),
    });
    const truncatedRes = await truncatedSink.persist({
      schemaVersion: 1,
      id: "fb-trunc-1",
      submittedAt: new Date(nowMs).toISOString(),
      actor: "reviewer-1",
      authMethod: "hmac-invite",
      repository: "acme/demo",
      targetNumber: null,
      category: "bug",
      decision: null,
      message: "Truncated 201 body should still succeed",
      pagePath: "/",
      viewport: "",
      pins: [],
      attachments: [],
      redactionCount: 0,
    });
    assert.equal(truncatedRes.sink, "github-issue");
    assert.equal(truncatedRes.location, "https://api.github.com/repos/acme/demo/issues");
  });
});
