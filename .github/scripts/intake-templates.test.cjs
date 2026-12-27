"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.join(__dirname, "..", "..");
const TEMPLATE_DIR = path.join(REPO_ROOT, "templates", "intake");

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_PNG_BASE64 = VALID_PNG_BYTES.toString("base64");

function createMockKv() {
  const store = new Map();
  return {
    store,
    async get(key) {
      const entry = store.get(key);
      return typeof entry?.value === "string" ? entry.value : null;
    },
    async getWithMetadata(key) {
      const entry = store.get(key);
      if (!entry) return { value: null, metadata: null };
      const bytes =
        entry.value instanceof Uint8Array
          ? entry.value
          : typeof entry.value === "string"
            ? Buffer.from(entry.value)
            : new Uint8Array(entry.value);
      return {
        value: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        metadata: entry.metadata ?? null,
      };
    },
    async put(key, value, options) {
      store.set(key, { value, metadata: options?.metadata });
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

test("templates/intake/wrangler.jsonc declares valid $0 melodic-intake KV template with zero embedded secrets", () => {
  const raw = fs.readFileSync(path.join(TEMPLATE_DIR, "wrangler.jsonc"), "utf8");
  const parsed = JSON.parse(raw);
  assert.equal(parsed.name, "melodic-intake");
  assert.equal(parsed.main, "worker.mjs");
  assert.ok(Array.isArray(parsed.kv_namespaces));
  assert.ok(parsed.kv_namespaces.some((ns) => ns.binding === "INTAKE_ATTACHMENTS_KV"));
  assert.ok(parsed.kv_namespaces.some((ns) => ns.binding === "INTAKE_RATELIMIT_KV"));
  assert.equal(typeof parsed.vars?.ALLOWED_REPOSITORIES, "string");
  assert.equal(Object.hasOwn(parsed.vars ?? {}, "TARGET_REPOSITORY"), false);
  assert.equal(Object.hasOwn(parsed.vars ?? {}, "GITHUB_INTAKE_TOKEN"), false);
  assert.equal(Object.hasOwn(parsed.vars ?? {}, "GITHUB_FEEDBACK_TOKEN"), false);
  assert.equal(Object.hasOwn(parsed.vars ?? {}, "HMAC_INVITE_SECRET"), false);
  assert.equal(raw.includes("ghp_"), false);
  assert.equal(raw.includes("friends"), false);
  assert.equal(
    String(parsed.vars?.ALLOWED_ORIGINS ?? "").includes("melodic-previews-public"),
    false,
  );
});

test("templates/intake/worker.mjs routes multi-repo allowlist, enforces repo-scoped App tokens, and serves authenticated attachments", async () => {
  const { createWorkerHandler } = await import(
    pathToFileURL(path.join(TEMPLATE_DIR, "worker.mjs")).href
  );
  const { signHmacInviteToken } = await import(
    pathToFileURL(
      path.join(REPO_ROOT, "packages/automation-core/src/capabilities/feedback-ingress/index.ts"),
    ).href
  );

  const unconfigured = createWorkerHandler({});
  assert.equal(
    (await unconfigured(new Request("https://intake.workers.dev/v1/intake", { method: "POST" })))
      .status,
    503,
  );

  for (const prefix of ["ghp_", "github_pat_", "gho_", "ghu_"]) {
    const disallowedHandler = createWorkerHandler({
      ALLOWED_REPOSITORIES: "acme/alpha",
      GITHUB_INTAKE_TOKEN: [prefix, "0".repeat(36)].join(""),
      HMAC_INVITE_SECRET: "worker-template-secret-at-least-32-bytes",
    });
    assert.equal(
      (
        await disallowedHandler(
          new Request("https://intake.workers.dev/v1/intake", { method: "POST" }),
        )
      ).status,
      503,
    );
  }

  const badRepoHandler = createWorkerHandler({
    ALLOWED_REPOSITORIES: "demo-no-owner",
    GITHUB_INTAKE_TOKEN: "ghs_test",
    HMAC_INVITE_SECRET: "worker-template-secret-at-least-32-bytes",
  });
  assert.equal(
    (await badRepoHandler(new Request("https://intake.workers.dev/health", { method: "GET" })))
      .status,
    503,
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

  const attKv = createMockKv();
  const rlKv = createMockKv();
  const mintedBodies = [];
  const posted = [];
  let clockMs = 1_800_000_000_000;
  const secret = "worker-multi-repo-secret-at-least-32-bytes";
  const auditEvents = [];

  const handler = createWorkerHandler(
    {
      ALLOWED_REPOSITORIES: "acme/alpha,acme/beta",
      ALLOWED_ORIGINS: "https://demo-shared.workers.dev",
      ALLOWED_TARGETS: "acme/alpha#12",
      ATTACHMENT_PUBLIC_BASE_URL: "https://intake.melodicsoftware.workers.dev",
      GITHUB_APP_ID: "4242",
      GITHUB_APP_INSTALLATION_ID: "98765",
      GITHUB_APP_PRIVATE_KEY: pem,
      HMAC_INVITE_SECRET: secret,
      INTAKE_ATTACHMENTS_KV: attKv,
      INTAKE_RATELIMIT_KV: rlKv,
      RATE_LIMIT_PER_HOUR: "20",
    },
    {
      now: () => clockMs,
      createId: () => "in-multi-1",
      onEvent: (event) => auditEvents.push(event),
      fetchImpl: async (url, init = {}) => {
        const body = JSON.parse(String(init.body ?? "{}"));
        if (String(url).endsWith("/access_tokens")) {
          mintedBodies.push(body);
          const repoName = body.repositories?.[0] ?? "unknown";
          return new Response(
            JSON.stringify({
              token: `ghs_${repoName}_${mintedBodies.length}`,
              expires_at: new Date(clockMs + 3_600_000).toISOString(),
            }),
            { status: 201 },
          );
        }
        posted.push({ url: String(url), auth: init.headers?.authorization, body });
        return new Response(
          JSON.stringify({ id: 55, html_url: "https://github.com/acme/alpha/issues/12" }),
          { status: 201 },
        );
      },
    },
  );

  const alphaToken = await signHmacInviteToken(
    {
      sub: "reviewer-alpha",
      exp: Math.floor(clockMs / 1000) + 600,
      repo: "acme/alpha",
      scope: "feedback",
      targetNumber: 12,
    },
    secret,
  );
  const betaToken = await signHmacInviteToken(
    {
      sub: "reviewer-beta",
      exp: Math.floor(clockMs / 1000) + 600,
      repo: "acme/beta",
      scope: "feedback",
    },
    secret,
  );

  const okAlpha = await handler(
    new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
      method: "POST",
      headers: {
        origin: "https://demo-shared.workers.dev",
        "x-feedback-token": alphaToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repository: "acme/alpha",
        category: "layout",
        message: "Header wraps on mobile",
        targetNumber: "12",
        attachments: [
          { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
        ],
      }),
    }),
  );
  assert.equal(okAlpha.status, 201);
  assert.equal(mintedBodies.length, 1);
  assert.deepEqual(mintedBodies[0], { repositories: ["alpha"], permissions: { issues: "write" } });
  assert.equal(posted[0].auth, "Bearer ghs_alpha_1");
  assert.ok(posted[0].url.endsWith("/repos/acme/alpha/issues/12/comments"));
  assert.match(
    posted[0].body.body,
    /https:\/\/intake\.melodicsoftware\.workers\.dev\/v1\/attachments\//u,
  );

  const storedKey = [...attKv.store.keys()][0];
  assert.ok(storedKey);

  const unauthGet = await handler(
    new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
      method: "GET",
    }),
  );
  assert.equal(unauthGet.status, 401);

  const crossRepoGet = await handler(
    new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
      method: "GET",
      headers: { "x-feedback-token": betaToken },
    }),
  );
  assert.equal(crossRepoGet.status, 403);

  const okGet = await handler(
    new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
      method: "GET",
      headers: {
        origin: "https://demo-shared.workers.dev",
        "x-feedback-token": alphaToken,
      },
    }),
  );
  assert.equal(okGet.status, 200);
  assert.equal(okGet.headers.get("content-type"), "image/png");
  assert.equal(okGet.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(okGet.headers.get("x-content-type-options"), "nosniff");
  assert.equal(okGet.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(Buffer.from(await okGet.arrayBuffer()), VALID_PNG_BYTES);

  const replayCrossRepo = await handler(
    new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
      method: "POST",
      headers: {
        origin: "https://demo-shared.workers.dev",
        "x-feedback-token": alphaToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repository: "acme/beta",
        category: "bug",
        message: "Cross-repo replay attempt",
      }),
    }),
  );
  assert.equal(replayCrossRepo.status, 403);

  const unlistedRepo = await handler(
    new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
      method: "POST",
      headers: {
        origin: "https://demo-shared.workers.dev",
        "x-feedback-token": betaToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repository: "acme/unlisted",
        category: "bug",
        message: "Unlisted repo attempt",
      }),
    }),
  );
  assert.equal(unlistedRepo.status, 403);
  assert.ok(auditEvents.some((e) => e.kind === "repository_denied"));

  clockMs += 3_550_000;
  const freshBetaToken = await signHmacInviteToken(
    {
      sub: "reviewer-beta",
      exp: Math.floor(clockMs / 1000) + 600,
      repo: "acme/beta",
      scope: "feedback",
    },
    secret,
  );
  const okBeta = await handler(
    new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
      method: "POST",
      headers: {
        origin: "https://demo-shared.workers.dev",
        "x-feedback-token": freshBetaToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repository: "acme/beta",
        category: "idea",
        message: "Add dark mode toggle",
      }),
    }),
  );
  assert.equal(okBeta.status, 201);
  assert.deepEqual(mintedBodies[1], { repositories: ["beta"], permissions: { issues: "write" } });

  const badBaseUrlHandler = createWorkerHandler({
    ALLOWED_REPOSITORIES: "acme/alpha",
    GITHUB_INTAKE_TOKEN: "ghs_test",
    HMAC_INVITE_SECRET: secret,
    ATTACHMENT_PUBLIC_BASE_URL: "http://evil.example",
  });
  assert.equal(
    (await badBaseUrlHandler(new Request("https://intake.workers.dev/health"))).status,
    503,
  );

  const badScopesHandler = createWorkerHandler({
    ALLOWED_REPOSITORIES: "acme/alpha,acme/beta",
    GITHUB_INTAKE_TOKEN: "ghs_test",
    CF_ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.com",
    CF_ACCESS_POLICY_AUD: "aud-1",
    CF_ACCESS_REPO_SCOPES: "{not-json",
  });
  assert.equal(
    (await badScopesHandler(new Request("https://intake.workers.dev/health"))).status,
    503,
  );

  const multiOwnerAppHandler = createWorkerHandler({
    ALLOWED_REPOSITORIES: "acme/alpha,other/beta",
    GITHUB_APP_ID: "12345",
    GITHUB_APP_INSTALLATION_ID: "67890",
    GITHUB_APP_PRIVATE_KEY: pem,
    HMAC_INVITE_SECRET: secret,
  });
  assert.equal(
    (await multiOwnerAppHandler(new Request("https://intake.workers.dev/health"))).status,
    503,
  );
});

test("templates/intake/worker.mjs default export reuses JWKS cache across requests", async () => {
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
      ALLOWED_REPOSITORIES: "acme/demo",
      GITHUB_INTAKE_TOKEN: "ghs_test",
      CF_ACCESS_TEAM_DOMAIN: "https://cachetest.cloudflareaccess.com",
      CF_ACCESS_POLICY_AUD: "aud-worker-cache",
      ALLOWED_ORIGINS: "https://demo.melodicsoftware.com",
      RATE_LIMIT_PER_HOUR: "5",
    };
    const makeReq = () =>
      new Request("https://intake.workers.dev/v1/intake", {
        method: "POST",
        headers: {
          origin: "https://demo.melodicsoftware.com",
          "cf-access-jwt-assertion": jwt,
          "content-type": "application/json",
        },
        body: JSON.stringify({ category: "bug", message: "Cache test request" }),
      });
    assert.equal((await workerMod.default.fetch(makeReq(), env)).status, 201);
    assert.equal((await workerMod.default.fetch(makeReq(), env)).status, 201);
    assert.equal(jwksFetches, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("templates/intake/intake-overlay.js is zero-dependency, Shadow-DOM isolated, supports data-repository, and fetches authenticated attachments", async () => {
  const raw = fs.readFileSync(path.join(TEMPLATE_DIR, "intake-overlay.js"), "utf8");
  assert.equal(/\binnerHTML\b/u.test(raw), false);
  assert.equal(/^\s*import\s+/mu.test(raw), false);
  assert.match(raw, /attachShadow\(/u);
  assert.match(raw, /touch-action:none/u);
  assert.match(raw, /pointercancel/u);

  const mod = await import(pathToFileURL(path.join(TEMPLATE_DIR, "intake-overlay.js")).href);
  assert.equal(mod.OVERLAY_ELEMENT_TAG, "intake-overlay");
  assert.equal(mod.OVERLAY_SHORTCUT_KEY, "u");
  assert.equal(mod.shouldIgnoreShortcutTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(mod.shouldIgnoreShortcutTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(mod.shouldIgnoreShortcutTarget({ tagName: "DIV" }), false);
  const shadowTextarea = { tagName: "TEXTAREA" };
  const shadowEvent = {
    target: { tagName: "INTAKE-OVERLAY" },
    composedPath: () => [shadowTextarea, { tagName: "INTAKE-OVERLAY" }],
  };
  assert.equal(mod.shouldIgnoreShortcutTarget(mod.resolveEventOriginTarget(shadowEvent)), true);
  assert.equal(
    mod.sanitizeAttachmentFilename("Screenshot 2026-12-26 at 1.23.45 PM.png"),
    "Screenshot-2026-12-26-at-1.23.45-PM.png",
  );
  assert.equal(mod.sanitizeAttachmentFilename("../../.."), "attachment.png");
  assert.equal(
    mod.buildAttachmentUrl(
      "https://intake.melodicsoftware.workers.dev/v1/intake",
      "feedback/2026-12-27/a.png",
    ),
    "https://intake.melodicsoftware.workers.dev/v1/attachments/feedback/2026-12-27/a.png",
  );
  const payload = mod.buildFeedbackPayload({
    repository: "melodic-software/automation-console",
    category: "ux",
    message: "Check repo field",
  });
  assert.equal(payload.repository, "melodic-software/automation-console");

  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    if (init.method === "GET") {
      return new Response(VALID_PNG_BYTES, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    return new Response(JSON.stringify({ ok: true, id: "in-1" }), { status: 201 });
  };
  const localTransport = mod.createFeedbackTransport({
    mode: "local",
    endpoint: "http://127.0.0.1:8775/api/feedback",
    authToken: "tok-local",
    fetchImpl: fakeFetch,
  });
  const cfTransport = mod.createFeedbackTransport({
    mode: "cloudflare",
    endpoint: "https://intake.melodicsoftware.workers.dev/v1/intake",
    authToken: "tok-1",
    fetchImpl: fakeFetch,
  });
  await localTransport.submit(mod.buildFeedbackPayload({ category: "bug", message: "Local test" }));
  await cfTransport.submit(payload);
  const blob = await cfTransport.fetchAttachment("feedback/2026-12-27/a.png");
  assert.equal(blob.size, VALID_PNG_BYTES.length);
  assert.equal(seen[0].init.credentials, "same-origin");
  assert.equal(seen[0].init.headers["x-feedback-token"], "tok-local");
  assert.equal(seen[1].init.credentials, "include");
  assert.equal(
    seen[2].url,
    "https://intake.melodicsoftware.workers.dev/v1/attachments/feedback/2026-12-27/a.png",
  );
  assert.equal(seen[2].init.headers["x-feedback-token"], "tok-1");

  for (const badEndpoint of [
    "http://evil.example/v1/intake",
    "//evil.example/v1/intake",
    "/\\evil.example/v1/intake",
    "ftp://localhost/v1/intake",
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
});

test("templates/intake/preview-relay-worker.mjs relays /v1/* intake routes via INTAKE binding, strips cookies, blocks unknown /v1/* paths, and falls through to ASSETS", async () => {
  const relayMod = await import(
    pathToFileURL(path.join(TEMPLATE_DIR, "preview-relay-worker.mjs")).href
  );
  const worker = relayMod.default;
  const forwardedRequests = [];
  const assetRequests = [];
  const env = {
    INTAKE: {
      async fetch(req) {
        forwardedRequests.push({
          url: req.url,
          method: req.method,
          headers: Object.fromEntries(req.headers.entries()),
          body: req.method === "POST" ? await req.text() : null,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    },
    ASSETS: {
      async fetch(req) {
        assetRequests.push(req.url);
        return new Response("<html>ok</html>", { status: 200 });
      },
    },
  };

  const submitRes = await worker.fetch(
    new Request("https://demo-melodic-previews-shared.melodic-software.workers.dev/v1/intake", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://demo-melodic-previews-shared.melodic-software.workers.dev",
        "cf-access-jwt-assertion": "jwt-token-abc",
        "cf-access-authenticated-user-email": "spoofed@example.com",
        cookie: "CF_Authorization=secret-cookie; other=1",
        "x-unexpected-header": "drop-me",
      },
      body: JSON.stringify({ repository: "melodic-software/games", message: "hi" }),
    }),
    env,
  );
  assert.equal(submitRes.status, 200);
  assert.equal(forwardedRequests.length, 1);
  assert.equal(
    forwardedRequests[0].url,
    "https://demo-melodic-previews-shared.melodic-software.workers.dev/v1/intake",
  );
  assert.equal(forwardedRequests[0].headers["cf-access-jwt-assertion"], "jwt-token-abc");
  assert.equal(
    Object.hasOwn(forwardedRequests[0].headers, "cf-access-authenticated-user-email"),
    false,
  );
  assert.equal(
    forwardedRequests[0].headers.origin,
    "https://demo-melodic-previews-shared.melodic-software.workers.dev",
  );
  assert.equal(Object.hasOwn(forwardedRequests[0].headers, "cookie"), false);
  assert.equal(Object.hasOwn(forwardedRequests[0].headers, "x-unexpected-header"), false);

  const attachRes = await worker.fetch(
    new Request(
      "https://demo-melodic-previews-shared.melodic-software.workers.dev/v1/attachments/feedback/a.png",
      {
        method: "GET",
        headers: { "cf-access-jwt-assertion": "jwt-token-abc" },
      },
    ),
    env,
  );
  assert.equal(attachRes.status, 200);
  assert.equal(
    forwardedRequests[1].url,
    "https://demo-melodic-previews-shared.melodic-software.workers.dev/v1/attachments/feedback/a.png",
  );

  const healthRes = await worker.fetch(
    new Request("https://demo-melodic-previews-shared.melodic-software.workers.dev/v1/health", {
      method: "GET",
    }),
    env,
  );
  assert.equal(healthRes.status, 200);
  assert.equal(
    forwardedRequests[2].url,
    "https://demo-melodic-previews-shared.melodic-software.workers.dev/health",
  );

  const wrongMethod = await worker.fetch(
    new Request("https://demo-melodic-previews-shared.melodic-software.workers.dev/v1/intake", {
      method: "GET",
    }),
    env,
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "POST, OPTIONS");
  assert.equal(wrongMethod.headers.get("cache-control"), "no-store");

  const headHealth = await worker.fetch(
    new Request("https://demo-melodic-previews-shared.melodic-software.workers.dev/v1/health", {
      method: "HEAD",
    }),
    env,
  );
  assert.equal(headHealth.status, 405);
  assert.equal(headHealth.headers.get("allow"), "GET, OPTIONS");

  for (const unknownPath of ["/v1/unknown", "/v1/attachments/", "/v1/"]) {
    const res = await worker.fetch(
      new Request(
        `https://demo-melodic-previews-shared.melodic-software.workers.dev${unknownPath}`,
      ),
      env,
    );
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.equal(assetRequests.length, 0);

  const staticRes = await worker.fetch(
    new Request("https://demo-melodic-previews-shared.melodic-software.workers.dev/index.html"),
    env,
  );
  assert.equal(staticRes.status, 200);
  assert.deepEqual(assetRequests, [
    "https://demo-melodic-previews-shared.melodic-software.workers.dev/index.html",
  ]);

  const unconfigured = await worker.fetch(
    new Request("https://demo-melodic-previews-shared.melodic-software.workers.dev/v1/intake", {
      method: "POST",
    }),
    {},
  );
  assert.equal(unconfigured.status, 503);
});
