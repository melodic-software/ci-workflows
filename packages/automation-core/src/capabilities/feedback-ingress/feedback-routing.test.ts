import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  alphaInvite,
  createKvWithMetadata,
  VALID_PNG_BASE64,
  VALID_PNG_BYTES,
} from "./feedback-routing.fixture.ts";
import {
  CloudflareKvAttachmentStore,
  compileAllowedTargets,
  createFeedbackIngressHandler,
  decodeSafeAttachmentKey,
  type FeedbackIngressAuditEvent,
  parseAllowedRepositories,
  resolveTargetRepository,
  signHmacInviteToken,
} from "./index.ts";

describe("feedback-ingress multi-repo routing and authenticated attachment GET", () => {
  it("validates multi-repo allowlists, per-repo targets, and safe attachment keys", () => {
    const allowed = parseAllowedRepositories(["acme/Alpha", "acme/beta"]);
    assert.equal(resolveTargetRepository("acme/alpha", allowed).repository, "acme/Alpha");
    assert.equal(resolveTargetRepository("acme/unknown", allowed).status, 403);
    assert.equal(resolveTargetRepository(undefined, allowed).status, 400);

    const single = parseAllowedRepositories(["acme/only"]);
    assert.equal(resolveTargetRepository(undefined, single).repository, "acme/only");

    const targets = compileAllowedTargets([], ["acme/alpha#7", "42"]);
    assert.equal(targets.globalTargets.has(42), true);
    assert.equal(targets.perRepoTargets.get("acme/alpha")?.has(7), true);
    assert.equal(targets.perRepoTargets.get("acme/beta")?.has(7) ?? false, false);

    assert.equal(
      decodeSafeAttachmentKey("feedback/2026-12-27/sub-0-abcd.png"),
      "feedback/2026-12-27/sub-0-abcd.png",
    );
    assert.equal(decodeSafeAttachmentKey("../etc/passwd"), null);
    assert.equal(decodeSafeAttachmentKey("feedback/%2e%2e/secret.png"), null);
    assert.equal(decodeSafeAttachmentKey("feedback/a\\b.png"), null);
    assert.equal(decodeSafeAttachmentKey("feedback/bad\u0000key.png"), null);
  });

  it("enforces multi-repo routing, cross-repo HMAC replay denial, and authenticated GET /v1/attachments/:key", async () => {
    const { nowMs, nowSec, secret, alphaTok } = await alphaInvite();
    const kv = createKvWithMetadata();
    const kvStore = new CloudflareKvAttachmentStore({ kv });
    const events: FeedbackIngressAuditEvent[] = [];
    const persistedRepos: string[] = [];
    let nextId = 0;

    const handler = createFeedbackIngressHandler({
      allowedRepositories: ["acme/alpha", "acme/beta"],
      allowedOrigins: ["https://preview.melodicsoftware.com"],
      allowedTargets: ["acme/alpha#10"],
      attachmentPublicBaseUrl: "https://intake.melodicsoftware.workers.dev",
      attachmentStore: kvStore,
      hmacInvite: { secret },
      resolveSink: (repository) => ({
        name: `sink:${repository}`,
        persist: async (record) => {
          persistedRepos.push(record.repository);
          return { sink: `sink:${repository}`, location: "ok", recordId: record.id };
        },
      }),
      onEvent: (event) => events.push(event),
      now: () => nowMs,
      createId: () => `in-route-${++nextId}`,
    });

    const betaTok = await signHmacInviteToken(
      { sub: "user-beta", exp: nowSec + 600, repo: "acme/beta", scope: "feedback" },
      secret,
    );

    const postRes = await handler(
      new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
        method: "POST",
        headers: { origin: "https://preview.melodicsoftware.com", "x-feedback-token": alphaTok },
        body: JSON.stringify({
          repository: "acme/alpha",
          category: "bug",
          message: "Broken button",
          targetNumber: 10,
          attachments: [
            { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(postRes.status, 201);
    assert.deepEqual(persistedRepos, ["acme/alpha"]);

    const storedKey = [...kv.store.keys()][0] ?? "";
    assert.ok(storedKey);

    assert.equal(
      (
        await handler(
          new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
            method: "GET",
          }),
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await handler(
          new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
            method: "GET",
            headers: { "x-feedback-token": betaTok },
          }),
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await handler(
          new Request(
            "https://intake.melodicsoftware.workers.dev/v1/attachments/feedback/bad%2f..%2fsecret.png",
            {
              method: "GET",
              headers: { "x-feedback-token": alphaTok },
            },
          ),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await handler(
          new Request(
            "https://intake.melodicsoftware.workers.dev/v1/attachments/%2e%2e/secret.png",
            {
              method: "GET",
              headers: { "x-feedback-token": alphaTok },
            },
          ),
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await handler(
          new Request(
            "https://intake.melodicsoftware.workers.dev/v1/attachments/feedback/missing.png",
            {
              method: "GET",
              headers: { "x-feedback-token": alphaTok },
            },
          ),
        )
      ).status,
      404,
    );

    const okAtt = await handler(
      new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
        method: "GET",
        headers: { origin: "https://preview.melodicsoftware.com", "x-feedback-token": alphaTok },
      }),
    );
    assert.equal(okAtt.status, 200);
    assert.equal(okAtt.headers.get("content-type"), "image/png");
    assert.equal(okAtt.headers.get("content-security-policy"), "default-src 'none'; sandbox");
    assert.equal(okAtt.headers.get("x-content-type-options"), "nosniff");
    assert.equal(okAtt.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(Buffer.from(await okAtt.arrayBuffer()), VALID_PNG_BYTES);

    const target10Tok = await signHmacInviteToken(
      {
        sub: "user-target-10",
        exp: nowSec + 600,
        repo: "acme/alpha",
        scope: "feedback",
        targetNumber: 10,
      },
      secret,
    );
    const target99Tok = await signHmacInviteToken(
      {
        sub: "user-target-99",
        exp: nowSec + 600,
        repo: "acme/alpha",
        scope: "feedback",
        targetNumber: 99,
      },
      secret,
    );
    assert.equal(
      (
        await handler(
          new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
            method: "GET",
            headers: { "x-feedback-token": target10Tok },
          }),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await handler(
          new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
            method: "GET",
            headers: { "x-feedback-token": target99Tok },
          }),
        )
      ).status,
      403,
    );
    const otherAlphaTok = await signHmacInviteToken(
      { sub: "user-alpha-other", exp: nowSec + 600, repo: "acme/alpha", scope: "feedback" },
      secret,
    );
    assert.equal(
      (
        await handler(
          new Request(`https://intake.melodicsoftware.workers.dev/v1/attachments/${storedKey}`, {
            method: "GET",
            headers: { "x-feedback-token": otherAlphaTok },
          }),
        )
      ).status,
      403,
    );

    const untargetedPost = await handler(
      new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
        method: "POST",
        headers: { origin: "https://preview.melodicsoftware.com", "x-feedback-token": alphaTok },
        body: JSON.stringify({
          repository: "acme/alpha",
          category: "bug",
          message: "Untargeted issue attachment",
          attachments: [
            { filename: "untargeted.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(untargetedPost.status, 201);
    const untargetedKey = [...kv.store.keys()].find((k) => k !== storedKey) ?? "";
    assert.ok(untargetedKey);
    assert.equal(
      (
        await handler(
          new Request(
            `https://intake.melodicsoftware.workers.dev/v1/attachments/${untargetedKey}`,
            {
              method: "GET",
              headers: { "x-feedback-token": target10Tok },
            },
          ),
        )
      ).status,
      403,
    );

    assert.throws(
      () =>
        createFeedbackIngressHandler({
          allowedRepositories: ["acme/alpha"],
          allowedOrigins: ["https://preview.melodicsoftware.com"],
          attachmentPublicBaseUrl: "http://evil.example",
          sink: {
            name: "noop",
            persist: async (r) => ({ sink: "noop", location: "ok", recordId: r.id }),
          },
          hmacInvite: { secret },
        }),
      /Invalid attachmentPublicBaseUrl/u,
    );

    assert.ok(events.some((e) => e.kind === "attachment_access_denied"));
  });
});
