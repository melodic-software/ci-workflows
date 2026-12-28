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
  createFeedbackIngressHandler,
  LocalFileAttachmentStore,
} from "./index.ts";

describe("feedback-ingress multi-repo routing and authenticated attachment GET", () => {
  it("handles local and write-only stores and rolls back failed writes", async () => {
    const { nowMs, secret, alphaTok } = await alphaInvite();
    const files = new Map<string, Uint8Array>();
    const localStore = new LocalFileAttachmentStore({
      baseDir: "/tmp/intake-att",
      fs: {
        mkdir: async () => {},
        appendFile: async () => {},
        writeFile: async (p, data) => {
          files.set(p, data);
        },
        readFile: async (p) => files.get(p) ?? null,
      },
    });
    const localStored = await localStore.put({
      submissionId: "sub-local",
      submittedAt: new Date(nowMs).toISOString(),
      repository: "acme/alpha",
      attachment: {
        filename: "shot.png",
        mimeType: "image/png",
        bytes: VALID_PNG_BYTES,
        sizeBytes: VALID_PNG_BYTES.length,
        extension: "png",
      },
    });
    assert.ok(localStore.get);
    const localBlob = await localStore.get(localStored.key);
    assert.ok(localBlob);
    assert.equal(localBlob.mimeType, "image/png");
    assert.equal(localBlob.repository, "acme/alpha");
    assert.deepEqual(Buffer.from(localBlob.bytes), VALID_PNG_BYTES);

    const writeOnlyKvStore = new CloudflareKvAttachmentStore({
      kv: {
        get: async () => null,
        put: async () => {},
      },
    });
    assert.equal(writeOnlyKvStore.get, undefined);
    const writeOnlyLocalStore = new LocalFileAttachmentStore({
      baseDir: "/tmp/intake-wo",
      fs: {
        mkdir: async () => {},
        appendFile: async () => {},
        writeFile: async () => {},
      },
    });
    assert.equal(writeOnlyLocalStore.get, undefined);

    const persistedAttachments: Array<string | undefined> = [];
    const noReadBackHandler = createFeedbackIngressHandler({
      allowedRepositories: ["acme/alpha"],
      allowedOrigins: ["https://preview.melodicsoftware.com"],
      attachmentPublicBaseUrl: "https://intake.melodicsoftware.workers.dev",
      attachmentStore: writeOnlyKvStore,
      hmacInvite: { secret },
      sink: {
        name: "capture",
        persist: async (r) => {
          for (const att of r.attachments) persistedAttachments.push(att.url);
          return { sink: "capture", location: "ok", recordId: r.id };
        },
      },
      now: () => nowMs,
    });
    const noReadBackRes = await noReadBackHandler(
      new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
        method: "POST",
        headers: { origin: "https://preview.melodicsoftware.com", "x-feedback-token": alphaTok },
        body: JSON.stringify({
          repository: "acme/alpha",
          category: "bug",
          message: "No dead attachment URL when store lacks read-back",
          attachments: [
            { filename: "shot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(noReadBackRes.status, 201);
    assert.deepEqual(persistedAttachments, [undefined]);

    const dotKv = createKvWithMetadata();
    const dotStore = new CloudflareKvAttachmentStore({ kv: dotKv, keyPrefix: ".attachments" });
    assert.throws(
      () => new CloudflareKvAttachmentStore({ kv: dotKv, keyPrefix: "a/b/c/d/e" }),
      /Invalid attachment path prefix/u,
    );
    let stampedDotUrl = "";
    const dotHandler = createFeedbackIngressHandler({
      allowedRepositories: ["acme/alpha"],
      allowedOrigins: ["https://preview.melodicsoftware.com"],
      attachmentPublicBaseUrl: "https://intake.melodicsoftware.workers.dev",
      attachmentStore: dotStore,
      hmacInvite: { secret },
      sink: {
        name: "dot-capture",
        persist: async (r) => {
          stampedDotUrl = r.attachments[0]?.url ?? "";
          return { sink: "dot-capture", location: "ok", recordId: r.id };
        },
      },
      now: () => nowMs,
    });
    const dotPost = await dotHandler(
      new Request("https://intake.melodicsoftware.workers.dev/v1/intake", {
        method: "POST",
        headers: { origin: "https://preview.melodicsoftware.com", "x-feedback-token": alphaTok },
        body: JSON.stringify({
          repository: "acme/alpha",
          category: "bug",
          message: "Dot prefix attachment round-trip",
          attachments: [
            { filename: "dot.png", mimeType: "image/png", bytesBase64: VALID_PNG_BASE64 },
          ],
        }),
      }),
    );
    assert.equal(dotPost.status, 201);
    assert.ok(stampedDotUrl.includes("/v1/attachments/.attachments/"));
    assert.equal(
      (
        await dotHandler(
          new Request(stampedDotUrl, {
            method: "GET",
            headers: { "x-feedback-token": alphaTok },
          }),
        )
      ).status,
      200,
    );

    const writeOrder: string[] = [];
    const removedPaths: string[] = [];
    const failingLocalStore = new LocalFileAttachmentStore({
      baseDir: "/tmp/intake-order",
      fs: {
        mkdir: async () => {},
        appendFile: async () => {},
        writeFile: async (p) => {
          writeOrder.push(p);
          if (!p.endsWith(".meta.json")) throw new Error("disk full");
        },
        unlink: async (p) => {
          removedPaths.push(p);
        },
      },
    });
    assert.ok(failingLocalStore.delete);
    await assert.rejects(
      () =>
        failingLocalStore.put({
          submissionId: "sub-fail",
          submittedAt: new Date(nowMs).toISOString(),
          repository: "acme/alpha",
          attachment: {
            filename: "fail.png",
            mimeType: "image/png",
            bytes: VALID_PNG_BYTES,
            sizeBytes: VALID_PNG_BYTES.length,
            extension: "png",
          },
        }),
      /disk full/u,
    );
    assert.equal(writeOrder.length, 2);
    assert.ok(writeOrder[0]?.endsWith(".meta.json"));
    assert.equal(removedPaths.length, 1);
    assert.ok(removedPaths[0]?.endsWith(".meta.json"));
  });
});
