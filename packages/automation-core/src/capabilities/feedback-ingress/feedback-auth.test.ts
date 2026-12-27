import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createFeedbackIngressHandler,
  type FeedbackIngressAuditEvent,
  GitHubIssueSink,
  GitHubRepoContentsAttachmentStore,
  signHmacInviteToken,
  verifyCloudflareAccessJwt,
  verifyHmacInviteToken,
} from "./index.ts";

function toBase64Url(input: Uint8Array | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return buf.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

describe("feedback-ingress auth, token allowlist, and origin auditing", () => {
  it("verifies Cloudflare Access RS256 JWTs and HMAC invite tokens via Web Crypto and fails closed on forgeries", async () => {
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

    const attackerKeyPair = await globalThis.crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const forgedHdr = toBase64Url(JSON.stringify({ alg: "RS256", kid: "key-1" }));
    const forgedPay = toBase64Url(
      JSON.stringify({ iss: teamDomain, aud: [policyAud], sub: "user-1", exp: nowSec + 300 }),
    );
    const forgedSig = await globalThis.crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      attackerKeyPair.privateKey,
      new TextEncoder().encode(`${forgedHdr}.${forgedPay}`),
    );
    const forgedJwtCheck = await verifyCloudflareAccessJwt(
      `${forgedHdr}.${forgedPay}.${toBase64Url(new Uint8Array(forgedSig))}`,
      { teamDomain, policyAud, fetchImpl: jwksFetch },
      nowMs,
    );
    assert.equal(forgedJwtCheck.ok, false);
    assert.equal(forgedJwtCheck.error, "Cloudflare Access JWT signature verification failed");

    for (const badAlg of ["none", "HS256"]) {
      const badAlgJwt = await makeJwt(
        { iss: teamDomain, aud: [policyAud], sub: "user-1", exp: nowSec + 300 },
        { alg: badAlg, kid: "key-1" },
      );
      const badAlgRes = await verifyCloudflareAccessJwt(
        badAlgJwt,
        { teamDomain, policyAud, fetchImpl: jwksFetch },
        nowMs,
      );
      assert.equal(badAlgRes.ok, false);
      assert.match(badAlgRes.error, /Unsupported or malformed/u);
    }

    const unknownKidJwt = await makeJwt(
      { iss: teamDomain, aud: [policyAud], sub: "user-1", exp: nowSec + 300 },
      { alg: "RS256", kid: "unknown-kid" },
    );
    const unknownKidCheck = await verifyCloudflareAccessJwt(
      unknownKidJwt,
      { teamDomain, policyAud, fetchImpl: jwksFetch },
      nowMs,
    );
    assert.equal(unknownKidCheck.ok, false);
    assert.equal(unknownKidCheck.error, "Cloudflare Access JWT signing key not found");

    const secret = "super-secret-invite-signing-key-32chars";
    await assert.rejects(
      () => signHmacInviteToken({ sub: "bad", exp: nowSec + 60, targetNumber: 0 }, secret),
      /positive safe integer/u,
    );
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

    const wrongSecretInvite = await signHmacInviteToken(
      { sub: "playtester-7", exp: nowSec + 600, repo: "acme/demo", scope: "feedback" },
      "different-signing-key-at-least-32-chars",
    );
    const wrongSecretCheck = await verifyHmacInviteToken(
      wrongSecretInvite,
      { secret, expectedRepo: "acme/demo" },
      nowMs,
    );
    assert.equal(wrongSecretCheck.ok, false);
    assert.equal(wrongSecretCheck.error, "HMAC invite token signature invalid");

    const forgedPayload = toBase64Url(
      JSON.stringify({ sub: "admin-forged", exp: nowSec + 600, repo: "acme/demo" }),
    );
    const [, originalSig = ""] = invite.split(".");
    const swappedCheck = await verifyHmacInviteToken(
      `${forgedPayload}.${originalSig}`,
      { secret, expectedRepo: "acme/demo" },
      nowMs,
    );
    assert.equal(swappedCheck.ok, false);
    assert.equal(swappedCheck.error, "HMAC invite token signature invalid");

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

  it("enforces GitHub App installation token allowlist and audits rejected origins", async () => {
    for (const prefix of ["ghp_", "github_pat_", "gho_", "ghu_"]) {
      const disallowedToken = [prefix, "0".repeat(36)].join("");
      assert.throws(
        () =>
          new GitHubIssueSink({
            repository: "acme/demo",
            token: disallowedToken,
            fetchImpl: async () => new Response("{}", { status: 201 }),
          }),
        /GitHub App installation token/u,
      );
      assert.throws(
        () =>
          new GitHubRepoContentsAttachmentStore({
            repository: "acme/demo",
            token: disallowedToken,
            fetchImpl: async () => new Response("{}", { status: 201 }),
          }),
        /GitHub App installation token/u,
      );
    }

    const events: FeedbackIngressAuditEvent[] = [];
    const handler = createFeedbackIngressHandler({
      repository: "acme/demo",
      allowedOrigins: [
        "https://demo.melodicsoftware.com",
        "https://*-melodic-previews-shared.<subdomain>.workers.dev",
        "*",
      ],
      sink: {
        name: "noop",
        persist: async (rec) => ({ sink: "noop", location: "noop", recordId: rec.id }),
      },
      hmacInvite: { secret: "super-secret-invite-signing-key-32chars" },
      onEvent: (event) => {
        events.push(event);
      },
    });
    assert.ok(
      events.some((e) => e.kind === "origin_config_invalid" && e.reason?.includes("<subdomain>")),
    );

    const deniedRes = await handler(
      new Request("https://ingress.example/feedback", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
    );
    assert.equal(deniedRes.status, 403);
    assert.ok(
      events.some((e) => e.kind === "origin_denied" && e.reason === "https://evil.example"),
    );
  });
});
