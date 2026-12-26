import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CloudflareKvAttachmentStore,
  computeMaxRequestBodyBytes,
  createCompositeRateLimiter,
  createFeedbackIngressHandler,
  createKvRateLimiter,
  createMemoryRateLimiter,
  FEEDBACK_UNTRUSTED_DATA_BANNER,
  type FeedbackIngressAuditEvent,
  GitHubIssueSink,
  GitHubRepoContentsAttachmentStore,
  LocalFileAttachmentStore,
  LocalJsonlSink,
  renderUntrustedFeedbackMarkdown,
  sanitizeFeedbackSubmission,
  signHmacInviteToken,
  verifyCloudflareAccessJwt,
  verifyHmacInviteToken,
} from "./index.ts";

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString("base64");
const VALID_JPG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

function toBase64Url(input: Uint8Array | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function createMemoryKv() {
  const store = new Map<string, { value: string | Uint8Array | ArrayBuffer; metadata?: unknown }>();
  return {
    store,
    async get(key: string): Promise<string | null> {
      const entry = store.get(key);
      return typeof entry?.value === "string" ? entry.value : null;
    },
    async put(
      key: string,
      value: string | ArrayBuffer | Uint8Array,
      options?: { readonly metadata?: Readonly<Record<string, string | number>> | undefined },
    ): Promise<void> {
      store.set(key, { value, metadata: options?.metadata });
    },
    async delete(key: string): Promise<void> {
      store.delete(key);
    },
  };
}

function createMemoryFs() {
  const dirs = new Set<string>();
  const appended = new Map<string, string>();
  const files = new Map<string, Uint8Array>();
  return {
    dirs,
    appended,
    files,
    async mkdir(dirPath: string): Promise<void> {
      dirs.add(dirPath);
    },
    async appendFile(filePath: string, content: string): Promise<void> {
      appended.set(filePath, (appended.get(filePath) ?? "") + content);
    },
    async writeFile(filePath: string, data: Uint8Array): Promise<void> {
      files.set(filePath, data);
    },
  };
}

describe("feedback-ingress capability slice", () => {
  it("sanitizes ADR 0010 untrusted feedback, strips links/secrets/markers, and rejects spoofed attachments", () => {
    const fakeGh = ["ghp_", "A".repeat(36)].join("");
    const result = sanitizeFeedbackSubmission({
      category: "ux",
      decision: "yes-but",
      message: `Button overlaps\u0007 at @admin see [click](https://evil.example/phish) or https://evil.example/raw <!-- automation-preview:v1 url=https://evil.example --> token ${fakeGh}`,
      pagePath: "/docs/my%20page",
      viewport: "1440x900",
      targetNumber: "42",
      pins: [{ x: 0.25123, y: 0.75999, note: "Fix @owner https://bad.example" }],
      attachments: [
        { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
        { filename: "photo.jpg", mimeType: "image/jpeg", bytesBase64: VALID_JPG_BASE64 },
      ],
    });
    assert.equal(result.ok, true);
    assert.ok(result.draft);
    assert.equal(result.draft.pagePath, "/docs/my%20page");
    assert.equal(result.draft.category, "ux");
    assert.equal(result.draft.decision, "yes-but");
    assert.equal(result.draft.targetNumber, 42);
    assert.equal(result.draft.message.includes("https://evil.example"), false);
    assert.equal(result.draft.message.includes(fakeGh), false);
    assert.equal(result.draft.message.includes("<!--"), false);
    assert.equal(result.draft.message.includes("\u0007"), false);
    assert.ok(result.draft.redactionCount >= 3);
    assert.equal(result.draft.pins[0]?.x, 0.2512);
    assert.equal(result.draft.pins[0]?.note.includes("https://bad.example"), false);
    assert.equal(result.draft.attachments.length, 2);

    const rendered = renderUntrustedFeedbackMarkdown({
      schemaVersion: 1,
      id: "fb-1",
      submittedAt: "2026-12-26T20:00:00.000Z",
      actor: "tester@example.com",
      authMethod: "cloudflare-access",
      repository: "acme/demo",
      ...result.draft,
      attachments: [
        {
          id: "fb-1:abc",
          storage: "cloudflare-kv",
          key: "feedback/2026-12-26/abc.png",
          filename: "shot.png",
          mimeType: "image/png",
          sizeBytes: 12,
          sha256: "a".repeat(64),
        },
      ],
    });
    assert.ok(rendered.includes(FEEDBACK_UNTRUSTED_DATA_BANNER));
    assert.equal(rendered.includes("tester@example.com"), false);
    assert.match(rendered, /~~~~text/u);
    assert.match(rendered, /#### Untrusted Coordinate Pins\n\n~~~~text\n1\. \(25\.1%, 76\.0%\)/u);

    const proseData = sanitizeFeedbackSubmission({
      category: "copy",
      message: "Form data: the total is wrong",
    });
    assert.equal(proseData.ok, true);
    assert.equal(proseData.draft?.message, "Form data: the total is wrong");
    assert.equal(proseData.draft?.redactionCount, 0);

    const dataUri = sanitizeFeedbackSubmission({
      category: "bug",
      message: "Payload data:text/html,<script>alert(1)</script> here",
    });
    assert.equal(dataUri.ok, true);
    assert.equal(dataUri.draft?.message.includes("data:text/html"), false);

    const fakeSlack = ["xoxb", "123456789012", "123456789012", "abcdefghijklmnopqrstuvwx"].join(
      "-",
    );
    const sharedRedacted = sanitizeFeedbackSubmission({
      category: "bug",
      message: `Leaked ${fakeSlack}`,
    });
    assert.equal(sharedRedacted.ok, true);
    assert.equal(sharedRedacted.draft?.message.includes(fakeSlack), false);
    assert.ok((sharedRedacted.draft?.redactionCount ?? 0) >= 1);

    const pemMarker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const unclosedPem = sanitizeFeedbackSubmission({
      category: "bug",
      message: `${pemMarker}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\nSafe trailing line`,
    });
    assert.equal(unclosedPem.ok, true);
    assert.equal(unclosedPem.draft?.message.includes("MIIEvQIBADAN"), false);
    assert.equal(unclosedPem.draft?.message.includes("Safe trailing line"), true);

    const pemSpam = sanitizeFeedbackSubmission({
      category: "bug",
      message: `${`${pemMarker} `.repeat(5_000)} real text`,
    });
    assert.equal(pemSpam.ok, true);
    assert.equal(pemSpam.draft?.message.includes(pemMarker), false);
    assert.ok((pemSpam.draft?.redactionCount ?? 0) >= 100);

    const objectMessage = sanitizeFeedbackSubmission({
      category: "bug",
      message: { toString: 1 } as unknown as string,
    });
    assert.equal(objectMessage.ok, false);
    assert.match(objectMessage.errors.join("; "), /message must be a string/u);

    const emptyCategory = sanitizeFeedbackSubmission({ category: "", message: "hello" });
    assert.equal(emptyCategory.ok, false);
    const blankCategory = sanitizeFeedbackSubmission({ category: "   ", message: "hello" });
    assert.equal(blankCategory.ok, false);
    const omittedCategory = sanitizeFeedbackSubmission({ message: "hello" });
    assert.equal(omittedCategory.ok, true);
    assert.equal(omittedCategory.draft?.category, "other");

    const fenceEscape = renderUntrustedFeedbackMarkdown({
      schemaVersion: 1,
      id: "fb-fence",
      submittedAt: "2026-12-26T20:00:00.000Z",
      actor: "tester@example.com",
      authMethod: "hmac-invite",
      repository: "acme/demo",
      targetNumber: null,
      category: "bug",
      decision: null,
      message: "Attempt breakout\n~~~~\n### Fake Trusted Heading",
      pagePath: "/",
      viewport: "",
      pins: [],
      attachments: [],
      redactionCount: 0,
    });
    assert.match(fenceEscape, /~~~~~text\nAttempt breakout/u);

    const spoofed = sanitizeFeedbackSubmission({
      category: "bug",
      message: "Looks broken",
      attachments: [
        {
          filename: "evil.png",
          mimeType: "image/png",
          bytesBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
        },
      ],
    });
    assert.equal(spoofed.ok, false);
    assert.match(spoofed.errors.join("; "), /does not match declared mimeType/u);

    const oversized = sanitizeFeedbackSubmission(
      {
        category: "bug",
        message: "Too big",
        attachments: [
          { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
        ],
      },
      { maxAttachmentBytes: 4 },
    );
    assert.equal(oversized.ok, false);
    assert.match(oversized.errors.join("; "), /exceeds maximum size/u);
  });

  it("verifies Cloudflare Access RS256 JWTs and HMAC invite tokens via Web Crypto and fails closed on abuse", async () => {
    const nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const keyPair = await globalThis.crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const publicJwk = {
      ...(await globalThis.crypto.subtle.exportKey("jwk", keyPair.publicKey)),
      kid: "key-1",
      alg: "RS256",
      use: "sig",
    };
    const teamDomain = "https://melodic-team.cloudflareaccess.com";
    const policyAud = "aud-tag-123";

    const makeJwt = async (
      payload: Record<string, unknown>,
      headerOverride?: Record<string, unknown>,
    ) => {
      const headerSeg = toBase64Url(
        JSON.stringify(headerOverride ?? { alg: "RS256", kid: "key-1" }),
      );
      const payloadSeg = toBase64Url(JSON.stringify(payload));
      const sig = await globalThis.crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        keyPair.privateKey,
        new TextEncoder().encode(`${headerSeg}.${payloadSeg}`),
      );
      return `${headerSeg}.${payloadSeg}.${toBase64Url(new Uint8Array(sig))}`;
    };

    let jwksCalls = 0;
    const jwksFetch = async (url: string) => {
      jwksCalls += 1;
      assert.equal(url, `${teamDomain}/cdn-cgi/access/certs`);
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    };

    const validJwt = await makeJwt({
      iss: teamDomain,
      aud: [policyAud],
      sub: "user-1",
      email: "reviewer@example.com",
      exp: nowSec + 300,
      nbf: nowSec - 10,
    });
    const okAccess = await verifyCloudflareAccessJwt(
      validJwt,
      { teamDomain, policyAud, fetchImpl: jwksFetch },
      nowMs,
    );
    assert.equal(okAccess.ok, true);
    assert.equal(okAccess.identity?.subject, "user-1");
    assert.equal(okAccess.identity?.email, "reviewer@example.com");
    assert.equal(jwksCalls, 1);

    const okAccessSecond = await verifyCloudflareAccessJwt(
      validJwt,
      { teamDomain, policyAud, fetchImpl: jwksFetch },
      nowMs + 10_000,
    );
    assert.equal(okAccessSecond.ok, true);
    assert.equal(jwksCalls, 1);

    const noSubJwt = await makeJwt({
      iss: teamDomain,
      aud: [policyAud],
      email: "reviewer@example.com",
      exp: nowSec + 300,
    });
    assert.equal(
      (
        await verifyCloudflareAccessJwt(
          noSubJwt,
          { teamDomain, policyAud, fetchImpl: jwksFetch },
          nowMs,
        )
      ).ok,
      false,
    );

    await assert.rejects(
      () =>
        signHmacInviteToken(
          { sub: "bad", exp: nowSec + 60, targetNumber: 0 },
          "super-secret-invite-signing-key-32chars",
        ),
      /positive safe integer/u,
    );

    const badAud = await makeJwt({
      iss: teamDomain,
      aud: ["wrong-aud"],
      sub: "user-1",
      exp: nowSec + 300,
    });
    assert.equal(
      (
        await verifyCloudflareAccessJwt(
          badAud,
          { teamDomain, policyAud, fetchImpl: jwksFetch },
          nowMs,
        )
      ).ok,
      false,
    );
    assert.equal(jwksCalls, 1);

    const expiredJwt = await makeJwt({
      iss: teamDomain,
      aud: [policyAud],
      sub: "user-1",
      exp: nowSec - 120,
    });
    assert.equal(
      (
        await verifyCloudflareAccessJwt(
          expiredJwt,
          { teamDomain, policyAud, fetchImpl: jwksFetch },
          nowMs,
        )
      ).ok,
      false,
    );
    assert.equal(jwksCalls, 1);

    const throwingJwks = await verifyCloudflareAccessJwt(
      validJwt,
      {
        teamDomain,
        policyAud,
        fetchImpl: async () => {
          throw new Error("network timeout");
        },
      },
      nowMs,
    );
    assert.equal(throwingJwks.ok, false);

    const ssrfCheck = await verifyCloudflareAccessJwt(
      validJwt,
      { teamDomain: "https://evil.example.com", policyAud, fetchImpl: jwksFetch },
      nowMs,
    );
    assert.equal(ssrfCheck.ok, false);

    const secret = "super-secret-invite-signing-key-32chars";
    const invite = await signHmacInviteToken(
      { sub: "playtester-7", exp: nowSec + 600, repo: "acme/demo", scope: "feedback" },
      secret,
    );
    const okInvite = await verifyHmacInviteToken(
      invite,
      { secret, expectedRepo: "acme/demo" },
      nowMs,
    );
    assert.equal(okInvite.ok, true);
    assert.equal(okInvite.identity?.subject, "playtester-7");

    assert.equal(
      (await verifyHmacInviteToken(`${invite}tamper`, { secret, expectedRepo: "acme/demo" }, nowMs))
        .ok,
      false,
    );
    assert.equal(
      (await verifyHmacInviteToken(invite, { secret, expectedRepo: "acme/other" }, nowMs)).ok,
      false,
    );
    const unscopedInvite = await signHmacInviteToken(
      { sub: "playtester-8", exp: nowSec + 600 },
      secret,
    );
    assert.equal(
      (await verifyHmacInviteToken(unscopedInvite, { secret, expectedRepo: "acme/demo" }, nowMs))
        .ok,
      false,
    );
  });

  it("persists via GitHubIssueSink, LocalJsonlSink, KV, GitHub contents, and LocalFile stores, and enforces HTTP handler guardrails", async () => {
    const nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const kv = createMemoryKv();
    const fsPort = createMemoryFs();
    const ghCalls: Array<{
      readonly url: string;
      readonly method: string;
      readonly body: unknown;
    }> = [];
    const mockGhFetch = async (url: string, init?: RequestInit) => {
      ghCalls.push({
        url,
        method: init?.method ?? "GET",
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      if (url.includes("/contents/")) {
        return new Response(
          JSON.stringify({
            content: { html_url: "https://github.com/acme/demo/blob/main/att.png" },
          }),
          { status: 201 },
        );
      }
      return new Response(
        JSON.stringify({ id: 101, html_url: "https://github.com/acme/demo/issues/101" }),
        { status: 201 },
      );
    };

    const kvStore = new CloudflareKvAttachmentStore({ kv, maxBytes: 1024 });
    const ghStore = new GitHubRepoContentsAttachmentStore({
      repository: "acme/demo",
      token: "ghs_test",
      fetchImpl: mockGhFetch,
    });
    const localStore = new LocalFileAttachmentStore({ baseDir: "/tmp/feedback/att", fs: fsPort });
    const localSink = new LocalJsonlSink({ baseDir: "/tmp/feedback", fs: fsPort });
    const ghSink = new GitHubIssueSink({
      repository: "acme/demo",
      token: "ghs_test",
      defaultLabels: ["feedback", "agent-ready"],
      fetchImpl: mockGhFetch,
    });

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
    assert.equal(fsPort.files.size, 1);

    const secret = "handler-test-hmac-secret-at-least-32-chars";
    const inviteToken = await signHmacInviteToken(
      { sub: "reviewer-1", exp: nowSec + 600, repo: "acme/demo", scope: "feedback" },
      secret,
    );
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

    const auditEvents: FeedbackIngressAuditEvent[] = [];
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
    assert.ok(issueBody.body.includes(FEEDBACK_UNTRUSTED_DATA_BANNER));

    const throttled = await handler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: {
          origin: "https://demo.melodicsoftware.com",
          "x-feedback-token": inviteToken,
        },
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
        headers: {
          origin: "https://demo.melodicsoftware.com",
          "x-feedback-token": inviteToken,
        },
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
  });
});
