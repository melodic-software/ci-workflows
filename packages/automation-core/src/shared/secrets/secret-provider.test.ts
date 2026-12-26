import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import {
  type AgentCredential,
  compareCodeUnits,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

import {
  collectSecretValues,
  parseStructuredAgentCredential,
  resolveSecretCredential,
} from "./index.ts";

test("collectSecretValues recursively extracts nested structured fields while preserving descriptor keys", () => {
  const metadata: Record<string, unknown> = {
    expiresAt: "2026-12-13T20:00:00Z",
    issuer: "https://broker.example.com",
    refreshToken: "rt-secret-9999",
    nested: [{ apiSecret: "nested-secret-abcd" }],
  };
  metadata.self = metadata;

  const credential: AgentCredential = {
    provider: "oidc-token-broker",
    authMode: "oauth-secret",
    envVar: "CLAUDE_CODE_OAUTH_TOKEN",
    secretName: "CLAUDE_CODE_OAUTH_TOKEN",
    value: "Bearer top-secret-token-1234",
    extraEnv: {
      OPENAI_API_KEY: "sk-extra-5678",
    },
    headers: {
      authorization: "Bearer header-secret-xyz",
    },
    metadata,
  };

  const values = collectSecretValues(credential);
  assert.ok(values.includes("Bearer top-secret-token-1234"));
  assert.ok(values.includes("top-secret-token-1234"));
  assert.ok(values.includes("sk-extra-5678"));
  assert.ok(values.includes("Bearer header-secret-xyz"));
  assert.ok(values.includes("header-secret-xyz"));
  assert.ok(values.includes("rt-secret-9999"));
  assert.ok(values.includes("nested-secret-abcd"));
  assert.equal(values.includes("2026-12-13T20:00:00Z"), false);
  assert.equal(values.includes("https://broker.example.com"), false);
  assert.equal(values.includes("oidc-token-broker"), false);
});

test("collectSecretValues collects every header and environment value, whatever its name", () => {
  const values = collectSecretValues({
    value: "main-secret",
    extraEnv: { scope: "env-secret-1", keyId: "env-secret-2" },
    headers: { type: "header-secret-1", scheme: "Token header-secret-2" },
    metadata: { scope: "read-only", keyId: "public-key-id" },
  });
  assert.deepEqual([...values].sort(compareCodeUnits), [
    "Token header-secret-2",
    "env-secret-1",
    "env-secret-2",
    "header-secret-1",
    "header-secret-2",
    "main-secret",
  ]);
});

test("the token broker accepts plain HTTP only for an allowed exact loopback host", async () => {
  const exchange = (brokerUrl: string, allowInsecureLocalHttp: boolean) =>
    resolveSecretCredential({
      provider: "oidc-token-broker",
      authMode: "oauth-secret",
      envVar: "API_KEY",
      secretName: "API_KEY",
      brokerUrl,
      oidcToken: "oidc-jwt",
      allowInsecureLocalHttp,
      fetchFn: async (url) => ({
        ok: true,
        status: 200,
        text: async () => `token-from ${url}`,
      }),
    });

  for (const host of ["[::1]", "127.0.0.1", "localhost"]) {
    const url = `http://${host}:8080/token`;
    assert.equal((await exchange(url, true)).value, `token-from ${url}`);
    await assert.rejects(() => exchange(url, false), {
      code: "SECRET_BROKER_URL_INVALID",
    });
  }
  for (const host of ["[::2]", "[::ffff:127.0.0.1]", "127.0.0.2"]) {
    await assert.rejects(() => exchange(`http://${host}:8080/token`, true), {
      code: "SECRET_BROKER_URL_INVALID",
    });
  }
});

test("resolveSecretCredential resolves env provider for plaintext, JSON, and self-hosted-none", async () => {
  const plain = await resolveSecretCredential({
    provider: "env",
    authMode: "metered-api-key",
    envVar: "OPENAI_API_KEY",
    secretName: "OPENAI_API_KEY",
    env: { OPENAI_API_KEY: "sk-test-value-1" },
  });
  assert.equal(plain.value, "sk-test-value-1");

  const structured = await resolveSecretCredential({
    provider: "env",
    authMode: "oauth-secret",
    envVar: "CUSTOM_JSON_CRED",
    secretName: "CUSTOM_JSON_CRED",
    env: {
      CUSTOM_JSON_CRED: JSON.stringify({
        token: "tok-123",
        headers: { "x-api-key": "hdr-456" },
      }),
    },
  });
  assert.equal(structured.value, "tok-123");
  assert.equal(structured.headers?.["x-api-key"], "hdr-456");

  const selfHosted = await resolveSecretCredential({
    provider: "env",
    authMode: "self-hosted-none",
    envVar: "OLLAMA_KEY",
    secretName: "OLLAMA_KEY",
    env: {},
  });
  assert.equal(selfHosted.value, "");
});

test("resolveSecretCredential supports vault-exec and custom-command without shell expansion", async () => {
  let seenBinary = "";
  let seenArgs: readonly string[] = [];
  const resolved = await resolveSecretCredential({
    provider: "vault-exec",
    authMode: "oauth-secret",
    envVar: "GEMINI_API_KEY",
    secretName: "kv/data/automation/gemini",
    command: ["vault", "kv", "get", "-format=json", "kv/automation/gemini"],
    executor: async (binary, args) => {
      seenBinary = binary;
      seenArgs = args;
      return {
        stdout: JSON.stringify({
          data: {
            data: {
              apiKey: "vault-secret-gemini",
              extraEnv: { GOOGLE_CLOUD_PROJECT: "proj-1" },
            },
          },
        }),
        stderr: "",
      };
    },
  });

  assert.equal(seenBinary, "vault");
  assert.deepEqual(seenArgs, ["kv", "get", "-format=json", "kv/automation/gemini"]);
  assert.equal(resolved.value, "vault-secret-gemini");
  assert.equal(resolved.extraEnv?.GOOGLE_CLOUD_PROJECT, "proj-1");

  await assert.rejects(
    () =>
      resolveSecretCredential({
        provider: "custom-command",
        authMode: "metered-api-key",
        envVar: "API_KEY",
        secretName: "API_KEY",
        command: [],
      }),
    SecurityGuardError,
  );
});

test("command providers pass only the defined environment values", async () => {
  let seenEnv: Readonly<Record<string, string>> = {};
  await resolveSecretCredential({
    provider: "custom-command",
    authMode: "metered-api-key",
    envVar: "API_KEY",
    secretName: "API_KEY",
    env: { KEPT: "yes", DROPPED: undefined },
    command: ["print-secret"],
    executor: async (_binary, _args, options) => {
      seenEnv = options.env;
      return { stdout: "secret-value", stderr: "" };
    },
  });
  assert.deepEqual(seenEnv, { KEPT: "yes" });
});

test("resolveSecretCredential exchanges OIDC token with broker endpoint and rejects insecure non-local HTTP", async () => {
  await assert.rejects(
    () =>
      resolveSecretCredential({
        provider: "oidc-token-broker",
        authMode: "oauth-secret",
        envVar: "ANTHROPIC_API_KEY",
        secretName: "ANTHROPIC_API_KEY",
        brokerUrl: "http://broker.remote.example/token",
        oidcToken: "oidc-jwt",
      }),
    SecurityGuardError,
  );

  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer oidc-jwt-abc");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        token: "ephemeral-oauth-secret",
        headers: { "x-broker-session": "sess-secret-1" },
      }),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected numeric loopback address");
    }
    const result = await resolveSecretCredential({
      provider: "oidc-token-broker",
      authMode: "oauth-secret",
      envVar: "CLAUDE_CODE_OAUTH_TOKEN",
      secretName: "CLAUDE_CODE_OAUTH_TOKEN",
      brokerUrl: `http://127.0.0.1:${address.port}/exchange`,
      oidcToken: "oidc-jwt-abc",
      allowInsecureLocalHttp: true,
    });
    assert.equal(result.value, "ephemeral-oauth-secret");
    assert.equal(result.headers?.["x-broker-session"], "sess-secret-1");
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test("parseStructuredAgentCredential rejects malformed JSON or missing non-local secret", () => {
  for (const raw of ["{bad-json", "   "]) {
    assert.throws(
      () =>
        parseStructuredAgentCredential(raw, {
          provider: "env",
          authMode: "metered-api-key",
          envVar: "OPENAI_API_KEY",
          secretName: "OPENAI_API_KEY",
        }),
      SecurityGuardError,
      JSON.stringify(raw),
    );
  }
});

test("collectSecretValues extracts nested leaves from preserved JSON auth documents while skipping metadata keys", async () => {
  const authDoc = {
    auth_mode: "chatgpt",
    last_refresh: "2026-12-26T18:00:00Z",
    OPENAI_API_KEY: null,
    tokens: {
      access_token: "opaque-access-token-abc123",
      refresh_token: "opaque-refresh-token-xyz789",
      id_token: "opaque-id-token-def456",
    },
  };
  const resolved = await resolveSecretCredential({
    provider: "vault-exec",
    authMode: "oauth-secret",
    envVar: "CODEX_AUTH_JSON",
    secretName: "kv/data/automation/codex",
    preserveJsonDocument: true,
    command: ["vault", "kv", "get", "-format=json", "kv/automation/codex"],
    executor: async () => ({
      stdout: JSON.stringify({ data: { data: authDoc } }),
      stderr: "",
    }),
  });
  assert.deepEqual(JSON.parse(resolved.value), authDoc);

  const values = collectSecretValues(resolved);
  assert.ok(values.includes("opaque-access-token-abc123"));
  assert.ok(values.includes("opaque-refresh-token-xyz789"));
  assert.ok(values.includes("opaque-id-token-def456"));
  assert.equal(values.includes("chatgpt"), false);
  assert.equal(values.includes("2026-12-26T18:00:00Z"), false);
});
