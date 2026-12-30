import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createKvWithMetadata, VALID_PNG_BASE64 } from "./feedback-routing.fixture.ts";
import { CloudflareKvAttachmentStore, createFeedbackIngressHandler } from "./index.ts";

describe("feedback-ingress multi-repo routing and authenticated attachment GET", () => {
  it("enforces per-repo Cloudflare Access scoping and fails closed in multi-repo deployments without scopes", async () => {
    const nowMs = 1_800_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const kp = await globalThis.crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pubJwk = await globalThis.crypto.subtle.exportKey("jwk", kp.publicKey);
    const signJwt = async (claims: Record<string, unknown>) => {
      const b64u = (v: string | Uint8Array) =>
        Buffer.from(v)
          .toString("base64")
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replaceAll("=", "");
      const input = `${b64u(JSON.stringify({ alg: "RS256", kid: "k-scope" }))}.${b64u(JSON.stringify(claims))}`;
      const sig = await globalThis.crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        kp.privateKey,
        new TextEncoder().encode(input),
      );
      return `${input}.${b64u(new Uint8Array(sig))}`;
    };
    const fetchJwks = async () =>
      new Response(
        JSON.stringify({ keys: [{ ...pubJwk, kid: "k-scope", alg: "RS256", use: "sig" }] }),
        { status: 200 },
      );

    const aliceJwt = await signJwt({
      iss: "https://scopetest.cloudflareaccess.com",
      aud: ["aud-scope"],
      sub: "user-alice",
      email: "alice@melodicsoftware.com",
      exp: nowSec + 600,
    });
    const bobJwt = await signJwt({
      iss: "https://scopetest.cloudflareaccess.com",
      aud: ["aud-scope"],
      sub: "user-bob",
      email: "bob@melodicsoftware.com",
      exp: nowSec + 600,
    });

    const kv = createKvWithMetadata();
    const kvStore = new CloudflareKvAttachmentStore({ kv });
    const unscopedMulti = createFeedbackIngressHandler({
      allowedRepositories: ["acme/alpha", "acme/beta"],
      allowedOrigins: ["https://preview.melodicsoftware.com"],
      attachmentStore: kvStore,
      cloudflareAccess: {
        teamDomain: "https://scopetest.cloudflareaccess.com",
        policyAud: "aud-scope",
        fetchImpl: fetchJwks,
      },
      resolveSink: () => ({
        name: "noop",
        find: async () => null,
        persist: async (r) => ({ sink: "noop", location: "ok", recordId: r.id }),
      }),
      now: () => nowMs,
    });
    assert.equal(
      (
        await unscopedMulti(
          new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
            method: "POST",
            headers: {
              origin: "https://preview.melodicsoftware.com",
              "cf-access-jwt-assertion": aliceJwt,
            },
            body: JSON.stringify({ repository: "acme/alpha", category: "bug", message: "Denied" }),
          }),
        )
      ).status,
      403,
    );

    const scopedMulti = createFeedbackIngressHandler({
      allowedRepositories: ["acme/alpha", "acme/beta"],
      allowedOrigins: ["https://preview.melodicsoftware.com"],
      attachmentStore: kvStore,
      cloudflareAccess: {
        teamDomain: "https://scopetest.cloudflareaccess.com",
        policyAud: "aud-scope",
        fetchImpl: fetchJwks,
        subjectAllowedRepositories: { "alice@melodicsoftware.com": ["acme/alpha"] },
      },
      resolveSink: () => ({
        name: "noop",
        find: async () => null,
        persist: async (r) => ({ sink: "noop", location: "ok", recordId: r.id }),
      }),
      now: () => nowMs,
      createId: () => "scoped-1",
    });

    const aliceAlphaPost = await scopedMulti(
      new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
        method: "POST",
        headers: {
          origin: "https://preview.melodicsoftware.com",
          "cf-access-jwt-assertion": aliceJwt,
        },
        body: JSON.stringify({
          repository: "acme/alpha",
          category: "bug",
          message: "Allowed for alpha",
          attachments: [
            { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(aliceAlphaPost.status, 201);
    const alphaKey = [...kv.store.keys()][0] ?? "";
    assert.ok(alphaKey);

    assert.equal(
      (
        await scopedMulti(
          new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
            method: "POST",
            headers: {
              origin: "https://preview.melodicsoftware.com",
              "cf-access-jwt-assertion": aliceJwt,
            },
            body: JSON.stringify({ repository: "acme/beta", category: "bug", message: "No beta" }),
          }),
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await scopedMulti(
          new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${alphaKey}`, {
            method: "GET",
            headers: { "cf-access-jwt-assertion": aliceJwt },
          }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await scopedMulti(
          new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${alphaKey}`, {
            method: "GET",
            headers: { "cf-access-jwt-assertion": bobJwt },
          }),
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await unscopedMulti(
          new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${alphaKey}`, {
            method: "GET",
            headers: { "cf-access-jwt-assertion": aliceJwt },
          }),
        )
      ).status,
      403,
    );
  });
});
