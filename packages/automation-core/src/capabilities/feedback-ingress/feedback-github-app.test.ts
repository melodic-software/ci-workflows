import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
import {
  createFeedbackIngressHandler,
  createGitHubAppTokenProvider,
  type FeedbackIngressAuditEvent,
  GitHubIssueSink,
  GitHubRepoContentsAttachmentStore,
} from "./index.ts";

describe("feedback-ingress auth, token allowlist, and origin auditing", () => {
  it("enforces GitHub App installation token allowlist and audits rejected origins", async () => {
    for (const prefix of ["ghp_", "github_pat_", "gho_", "ghu_"]) {
      const disallowedToken = [prefix, "0".repeat(36)].join("");
      assert.throws(
        () =>
          new GitHubIssueSink({
            readIssueRules: async () => TEXT_RULES.issue,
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
        find: async () => null,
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
      readIssueRules: async () => TEXT_RULES.issue,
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
