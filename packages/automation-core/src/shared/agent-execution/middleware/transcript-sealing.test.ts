import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  unsealLanePayload,
  withTranscriptSealing,
} from "./transcript-sealing.ts";
import type { ExecutionContext } from "./types.ts";

test("withTranscriptSealing seals a transcript as UTF-8 text, replacing invalid bytes", async () => {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-seal-utf8-"));
  try {
    const transcriptPath = path.join(outputDir, "transcript.txt");
    fs.writeFileSync(transcriptPath, Buffer.from([0x61, 0xff, 0x62]));
    const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
    const ctx = {
      outputDir,
      sealPublicKey: publicKey
        .export({ format: "pem", type: "spki" })
        .toString(),
      outcome: { transcriptPath },
    } as unknown as ExecutionContext;

    await withTranscriptSealing(ctx, async () => {});

    const envelope = JSON.parse(
      fs.readFileSync(path.join(outputDir, "transcript.sealed.json"), "utf8"),
    );
    assert.equal(
      unsealLanePayload(envelope, privateKey).toString("hex"),
      "61efbfbd62",
    );
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
});
