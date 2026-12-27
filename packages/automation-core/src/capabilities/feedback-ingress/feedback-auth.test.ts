import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createFeedbackIngressHandler,
  createGitHubAppTokenProvider,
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

  it("mints, caches, and refreshes GitHub App ghs_ installation tokens via Web Crypto", async () => {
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
    const pemHeader = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const pemFooter = ["-----END ", "PRIVATE KEY-----"].join("");
    const pem = [pemHeader, Buffer.from(pkcs8).toString("base64"), pemFooter].join("\n");

    let clockMs = 1_800_000_000_000;
    let mintCalls = 0;
    const provider = createGitHubAppTokenProvider({
      appId: "12345",
      installationId: "67890",
      privateKeyPem: pem,
      repository: "acme/demo",
      now: () => clockMs,
      fetchImpl: async (url, init) => {
        mintCalls += 1;
        assert.equal(url, "https://api.github.com/app/installations/67890/access_tokens");
        assert.match(
          String((init?.headers as Record<string, string>)?.authorization ?? ""),
          /^Bearer /u,
        );
        const reqBody = JSON.parse(String(init?.body ?? "{}")) as {
          readonly repositories?: readonly string[];
          readonly permissions?: Record<string, string>;
        };
        assert.deepEqual(reqBody.repositories, ["demo"]);
        assert.deepEqual(reqBody.permissions, { issues: "write" });
        return new Response(
          JSON.stringify({
            token: `ghs_minted_${mintCalls}`,
            expires_at: new Date(clockMs + 3_600_000).toISOString(),
          }),
          { status: 201 },
        );
      },
    });

    assert.equal(await provider(), "ghs_minted_1");
    assert.equal(await provider(), "ghs_minted_1");
    assert.equal(mintCalls, 1);

    clockMs += 3_550_000;
    assert.equal(await provider(), "ghs_minted_2");
    assert.equal(mintCalls, 2);

    const badProviderSink = new GitHubIssueSink({
      repository: "acme/demo",
      tokenProvider: async () => ["github_pat_", "0".repeat(36)].join(""),
      fetchImpl: async () => new Response("{}", { status: 201 }),
    });
    await assert.rejects(
      () =>
        badProviderSink.persist({
          schemaVersion: 1,
          id: "fb-bad-tok",
          submittedAt: new Date(clockMs).toISOString(),
          actor: "reviewer-1",
          authMethod: "hmac-invite",
          repository: "acme/demo",
          targetNumber: null,
          category: "bug",
          decision: null,
          message: "Should fail before network call",
          pagePath: "/",
          viewport: "",
          pins: [],
          attachments: [],
          redactionCount: 0,
        }),
      /GitHub App installation token/u,
    );
  });
});
