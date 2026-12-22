import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  type AgentCredential,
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
  assert.deepEqual(seenArgs, [
    "kv",
    "get",
    "-format=json",
    "kv/automation/gemini",
  ]);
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
  assert.throws(
    () =>
      parseStructuredAgentCredential("{bad-json", {
        provider: "env",
        authMode: "metered-api-key",
        envVar: "OPENAI_API_KEY",
        secretName: "OPENAI_API_KEY",
      }),
    SecurityGuardError,
  );
  assert.throws(
    () =>
      parseStructuredAgentCredential("   ", {
        provider: "env",
        authMode: "metered-api-key",
        envVar: "OPENAI_API_KEY",
        secretName: "OPENAI_API_KEY",
      }),
    SecurityGuardError,
  );
});
