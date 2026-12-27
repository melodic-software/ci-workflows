"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.join(__dirname, "..", "..");
const TEMPLATE_DIR = path.join(REPO_ROOT, "templates", "feedback-ingress");

test("templates/feedback-ingress/wrangler.jsonc declares valid $0 Workers KV template with zero embedded secrets", () => {
  const raw = fs.readFileSync(path.join(TEMPLATE_DIR, "wrangler.jsonc"), "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.main, "worker.mjs");
  assert.ok(Array.isArray(parsed.kv_namespaces));
  assert.ok(parsed.kv_namespaces.some((ns) => ns.binding === "FEEDBACK_ATTACHMENTS_KV"));
  assert.ok(parsed.kv_namespaces.some((ns) => ns.binding === "FEEDBACK_RATELIMIT_KV"));
  assert.equal(Object.hasOwn(parsed.vars ?? {}, "GITHUB_FEEDBACK_TOKEN"), false);
  assert.equal(Object.hasOwn(parsed.vars ?? {}, "HMAC_INVITE_SECRET"), false);
  assert.equal(raw.includes("ghp_"), false);
  assert.equal(raw.includes("friends"), false);
  assert.equal(
    String(parsed.vars?.ALLOWED_ORIGINS ?? "").includes("melodic-previews-public"),
    false,
  );
});

test("templates/feedback-ingress/worker.mjs handles authenticated feedback E2E and fails closed when unconfigured", async () => {
  const { createWorkerHandler } = await import(
    pathToFileURL(path.join(TEMPLATE_DIR, "worker.mjs")).href
  );
  const { signHmacInviteToken } = await import(
    pathToFileURL(
      path.join(REPO_ROOT, "packages/automation-core/src/capabilities/feedback-ingress/index.ts"),
    ).href
  );

  const unconfigured = createWorkerHandler({});
  const unconfRes = await unconfigured(
    new Request("https://fb.workers.dev/feedback", { method: "POST" }),
  );
  assert.equal(unconfRes.status, 503);

  for (const prefix of ["ghp_", "github_pat_", "gho_", "ghu_"]) {
    const disallowedHandler = createWorkerHandler({
      TARGET_REPOSITORY: "acme/demo",
      GITHUB_FEEDBACK_TOKEN: [prefix, "0".repeat(36)].join(""),
      HMAC_INVITE_SECRET: "worker-template-secret-at-least-32-bytes",
    });
    const res = await disallowedHandler(
      new Request("https://fb.workers.dev/feedback", { method: "POST" }),
    );
    assert.equal(res.status, 503);
  }

  const badRepoHandler = createWorkerHandler({
    TARGET_REPOSITORY: "demo",
    GITHUB_FEEDBACK_TOKEN: "ghs_test",
    HMAC_INVITE_SECRET: "worker-template-secret-at-least-32-bytes",
  });
  const badRepoRes = await badRepoHandler(
    new Request("https://fb.workers.dev/health", { method: "GET" }),
  );
  assert.equal(badRepoRes.status, 503);

  const kvMap = new Map();
  const mockKv = {
    async get(key) {
      return kvMap.get(key) ?? null;
    },
    async put(key, val) {
      kvMap.set(key, val);
    },
  };
  const posted = [];
  const mockFetch = async (url, init = {}) => {
    posted.push({ url, method: init.method, body: JSON.parse(String(init.body ?? "{}")) });
    return new Response(
      JSON.stringify({ id: 55, html_url: "https://github.com/acme/demo/issues/55" }),
      { status: 201 },
    );
  };

  const nowMs = 1_800_000_000_000;
  const secret = "worker-template-secret-at-least-32-bytes";
  const token = await signHmacInviteToken(
    {
      sub: "external-reviewer",
      exp: Math.floor(nowMs / 1000) + 600,
      repo: "acme/demo",
      scope: "feedback",
      targetNumber: 12,
    },
    secret,
  );
  const handler = createWorkerHandler(
    {
      TARGET_REPOSITORY: "acme/demo",
      GITHUB_FEEDBACK_TOKEN: "ghs_test",
      HMAC_INVITE_SECRET: secret,
      ALLOWED_ORIGINS: "https://demo-shared.workers.dev",
      ALLOWED_TARGET_NUMBERS: "12",
      FEEDBACK_ATTACHMENTS_KV: mockKv,
      FEEDBACK_RATELIMIT_KV: mockKv,
      RATE_LIMIT_PER_HOUR: "2",
    },
    { fetchImpl: mockFetch, now: () => nowMs, createId: () => "fb-worker-1", onEvent: () => {} },
  );

  const res = await handler(
    new Request("https://fb.workers.dev/feedback", {
      method: "POST",
      headers: {
        origin: "https://demo-shared.workers.dev",
        "x-feedback-token": token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        category: "layout",
        message: "Header wraps awkwardly on mobile",
        targetNumber: "12",
      }),
    }),
  );
  assert.equal(res.status, 201);
  assert.equal(posted.length, 1);
  assert.ok(posted[0].url.endsWith("/repos/acme/demo/issues/12/comments"));
});

test("templates/feedback-ingress/worker.mjs default export reuses JWKS cache across requests", async () => {
  const workerMod = await import(pathToFileURL(path.join(TEMPLATE_DIR, "worker.mjs")).href);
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
  const publicJwk = await globalThis.crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const b64u = (buf) => Buffer.from(buf).toString("base64url");
  const nowSec = Math.floor(Date.now() / 1000);
  const headerSeg = b64u(JSON.stringify({ alg: "RS256", kid: "worker-k1" }));
  const payloadSeg = b64u(
    JSON.stringify({
      iss: "https://cachetest.cloudflareaccess.com",
      aud: ["aud-worker-cache"],
      sub: "opaque-worker-user",
      exp: nowSec + 300,
    }),
  );
  const sigBuf = await globalThis.crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    keyPair.privateKey,
    new TextEncoder().encode(`${headerSeg}.${payloadSeg}`),
  );
  const jwt = `${headerSeg}.${payloadSeg}.${b64u(new Uint8Array(sigBuf))}`;

  let jwksFetches = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const href = String(url);
    if (href.endsWith("/cdn-cgi/access/certs")) {
      jwksFetches += 1;
      return new Response(
        JSON.stringify({ keys: [{ ...publicJwk, kid: "worker-k1", alg: "RS256", use: "sig" }] }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({ id: 77, html_url: "https://github.com/acme/demo/issues/77" }),
      { status: 201 },
    );
  };
  try {
    const env = {
      TARGET_REPOSITORY: "acme/demo",
      GITHUB_FEEDBACK_TOKEN: "ghs_test",
      CF_ACCESS_TEAM_DOMAIN: "https://cachetest.cloudflareaccess.com",
      CF_ACCESS_POLICY_AUD: "aud-worker-cache",
      ALLOWED_ORIGINS: "https://demo.melodicsoftware.com",
      RATE_LIMIT_PER_HOUR: "5",
    };
    const makeReq = () =>
      new Request("https://fb.workers.dev/feedback", {
        method: "POST",
        headers: {
          origin: "https://demo.melodicsoftware.com",
          "cf-access-jwt-assertion": jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({ category: "bug", message: "Cache test request" }),
      });
    const r1 = await workerMod.default.fetch(makeReq(), env);
    const r2 = await workerMod.default.fetch(makeReq(), env);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(jwksFetches, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("templates/feedback-ingress/worker.mjs mints and refreshes GitHub App installation tokens past expiry", async () => {
  const { createWorkerHandler } = await import(
    pathToFileURL(path.join(TEMPLATE_DIR, "worker.mjs")).href
  );
  const { signHmacInviteToken } = await import(
    pathToFileURL(
      path.join(REPO_ROOT, "packages/automation-core/src/capabilities/feedback-ingress/index.ts"),
    ).href
  );
  const appKeyPair = await globalThis.crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(
    await globalThis.crypto.subtle.exportKey("pkcs8", appKeyPair.privateKey),
  );
  const pem = [
    ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
    Buffer.from(pkcs8).toString("base64"),
    ["-----END ", "PRIVATE KEY-----"].join(""),
  ].join("\n");

  let clockMs = 1_800_000_000_000;
  let mintCount = 0;
  const issueAuthHeaders = [];
  const secret = "worker-app-token-secret-at-least-32-bytes";
  const handler = createWorkerHandler(
    {
      TARGET_REPOSITORY: "acme/demo",
      GITHUB_APP_ID: "4242",
      GITHUB_APP_INSTALLATION_ID: "98765",
      GITHUB_APP_PRIVATE_KEY: pem,
      HMAC_INVITE_SECRET: secret,
      ALLOWED_ORIGINS: "https://demo-shared.workers.dev",
      RATE_LIMIT_PER_HOUR: "10",
    },
    {
      now: () => clockMs,
      onEvent: () => {},
      fetchImpl: async (url, init = {}) => {
        if (String(url).endsWith("/access_tokens")) {
          mintCount += 1;
          return new Response(
            JSON.stringify({
              token: `ghs_worker_${mintCount}`,
              expires_at: new Date(clockMs + 3_600_000).toISOString(),
            }),
            { status: 201 },
          );
        }
        issueAuthHeaders.push(init.headers?.authorization);
        return new Response(
          JSON.stringify({ id: 99, html_url: "https://github.com/acme/demo/issues/99" }),
          { status: 201 },
        );
      },
    },
  );
  const send = async () => {
    const token = await signHmacInviteToken(
      {
        sub: "app-tester",
        exp: Math.floor(clockMs / 1000) + 600,
        repo: "acme/demo",
        scope: "feedback",
      },
      secret,
    );
    return await handler(
      new Request("https://fb.workers.dev/feedback", {
        method: "POST",
        headers: {
          origin: "https://demo-shared.workers.dev",
          "x-feedback-token": token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ category: "bug", message: "App token refresh check" }),
      }),
    );
  };

  assert.equal((await send()).status, 201);
  assert.equal((await send()).status, 201);
  assert.equal(mintCount, 1);

  clockMs += 3_550_000;
  assert.equal((await send()).status, 201);
  assert.equal(mintCount, 2);
  assert.deepEqual(issueAuthHeaders, [
    "Bearer ghs_worker_1",
    "Bearer ghs_worker_1",
    "Bearer ghs_worker_2",
  ]);
});

test("templates/feedback-ingress/feedback-overlay.js is zero-dependency, Shadow-DOM isolated, free of innerHTML, and transport-pluggable", async () => {
  const raw = fs.readFileSync(path.join(TEMPLATE_DIR, "feedback-overlay.js"), "utf8");
  assert.equal(/\binnerHTML\b/u.test(raw), false);
  assert.equal(/^\s*import\s+/mu.test(raw), false);
  assert.match(raw, /attachShadow\(/u);
  assert.match(raw, /touch-action:none/u);
  assert.match(raw, /pointercancel/u);

  const mod = await import(pathToFileURL(path.join(TEMPLATE_DIR, "feedback-overlay.js")).href);
  assert.equal(mod.OVERLAY_SHORTCUT_KEY, "u");
  assert.equal(mod.shouldIgnoreShortcutTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(mod.shouldIgnoreShortcutTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(mod.shouldIgnoreShortcutTarget({ tagName: "DIV" }), false);
  const shadowTextarea = { tagName: "TEXTAREA" };
  const shadowEvent = {
    target: { tagName: "FEEDBACK-OVERLAY" },
    composedPath: () => [shadowTextarea, { tagName: "FEEDBACK-OVERLAY" }],
  };
  assert.equal(mod.shouldIgnoreShortcutTarget(mod.resolveEventOriginTarget(shadowEvent)), true);
  assert.equal(
    mod.sanitizeAttachmentFilename("Screenshot 2026-12-26 at 1.23.45 PM.png"),
    "Screenshot-2026-12-26-at-1.23.45-PM.png",
  );
  assert.equal(mod.sanitizeAttachmentFilename("../../.."), "attachment.png");

  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ ok: true, id: "fb-1" }), { status: 201 });
  };
  const localTransport = mod.createFeedbackTransport({
    mode: "local",
    endpoint: "http://127.0.0.1:8775/api/feedback",
    authToken: "tok-1",
    fetchImpl: fakeFetch,
  });
  const cfTransport = mod.createFeedbackTransport({
    mode: "cloudflare",
    endpoint: "https://ingress.melodicsoftware.workers.dev/feedback",
    fetchImpl: fakeFetch,
  });
  await localTransport.submit(mod.buildFeedbackPayload({ category: "bug", message: "Local test" }));
  await cfTransport.submit(mod.buildFeedbackPayload({ category: "ux", message: "Edge test" }));

  for (const badEndpoint of [
    "http://evil.example/feedback",
    "//evil.example/feedback",
    "/\\evil.example/feedback",
    "ftp://localhost/feedback",
  ]) {
    const insecureTransport = mod.createFeedbackTransport({
      mode: "cloudflare",
      endpoint: badEndpoint,
      authToken: "tok-secret",
      fetchImpl: fakeFetch,
    });
    await assert.rejects(
      () => insecureTransport.submit(mod.buildFeedbackPayload({ category: "bug", message: "No" })),
      /insecure/u,
    );
  }

  assert.equal(seen.length, 2);
  assert.equal(seen[0].init.credentials, "same-origin");
  assert.equal(seen[0].init.headers["x-feedback-token"], "tok-1");
  assert.equal(seen[1].init.credentials, "include");
});
