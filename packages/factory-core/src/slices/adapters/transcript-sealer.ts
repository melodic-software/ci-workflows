/**
 * X25519 + HKDF-SHA256 + AES-256-GCM transcript & telemetry sealing middleware:
 * Wire-compatible with `upload-lane-transcript/seal-transcript.cjs` (`lane-output/v1`),
 * binding every sealed record to `(payloadName, runId, jobId)` and refusing to seal any
 * payload that fails credential scanning.
 */

import crypto from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { ok } from "../../shared/result.ts";
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./adapter-constants.mjs";
import { holdsCredential } from "./adapter-security.mjs";
import type { AgentMiddleware } from "./pipeline-types.ts";

export const SEAL_FORMAT_VERSION = 1;
export const TRANSCRIPT_PAYLOAD_NAME = "transcript.json.gz";
export const TELEMETRY_PAYLOAD_NAME = "otel.jsonl.gz";
export const MAX_SEALED_ARTIFACT_BYTES = 63 * 1024 * 1024;

const JOB_ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/u;
const RUN_ID_PATTERN = /^[1-9][0-9]{0,19}$/u;
const KEY_LINE_PATTERN = /^x25519 ([0-9a-f]{16}) ([A-Za-z0-9+/]{43}=)$/u;
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export class TranscriptSealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptSealError";
  }
}

export interface ParsedSealPublicKey {
  readonly keyId: string;
  readonly raw: Buffer;
  readonly key: crypto.KeyObject;
}

export interface TranscriptSealingOptions {
  readonly publicKey: string;
  readonly runId: string;
  readonly jobId: string;
  readonly outputDir?: string;
  readonly maxArtifactBytes?: number;
}

function keyIdOf(raw: Buffer): string {
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/**
 * Parse a one-line recipient public key (`x25519 <16-hex-key-id> <base64-32-byte-key>`).
 */
export function parseSealPublicKey(text: string): ParsedSealPublicKey {
  const match = KEY_LINE_PATTERN.exec(String(text).trim());
  const raw = match ? Buffer.from(match[2] ?? "", "base64") : null;
  if (
    !match ||
    raw === null ||
    raw.length !== 32 ||
    keyIdOf(raw) !== match[1]
  ) {
    throw new TranscriptSealError(
      "the public key holds no x25519 key line with a matching key id",
    );
  }
  return Object.freeze({
    keyId: match[1],
    raw,
    key: crypto.createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    }),
  });
}

/**
 * Seal raw payload bytes into the `lane-output/v1` binary envelope bound to `(payloadName, runId, jobId)`.
 */
export function sealLanePayload(params: {
  readonly publicKey: string | ParsedSealPublicKey;
  readonly payloadName: string;
  readonly data: Buffer;
  readonly runId: string;
  readonly jobId: string;
}): Buffer {
  const recipient =
    typeof params.publicKey === "string"
      ? parseSealPublicKey(params.publicKey)
      : params.publicKey;
  if (!RUN_ID_PATTERN.test(String(params.runId))) {
    throw new TranscriptSealError("runId must be a positive numeric run id");
  }
  if (!JOB_ID_PATTERN.test(String(params.jobId))) {
    throw new TranscriptSealError("jobId is not a valid job key");
  }
  const bound = Buffer.from(
    `lane-output/v${SEAL_FORMAT_VERSION}\0${params.payloadName}\0${params.runId}\0${params.jobId}`,
  );
  const ephemeral = crypto.generateKeyPairSync("x25519");
  const epk = ephemeral.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  const nonce = crypto.randomBytes(12);
  const header = Buffer.concat([
    Buffer.from([SEAL_FORMAT_VERSION]),
    Buffer.from(recipient.keyId, "hex"),
    epk,
    nonce,
  ]);
  const shared = crypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: recipient.key,
  });
  const key = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      shared,
      Buffer.concat([epk, recipient.raw]),
      Buffer.concat([bound, Buffer.from([0]), header]),
      32,
    ),
  );
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.concat([header, bound]));
  return Buffer.concat([
    header,
    cipher.update(params.data),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function readCleanFile(
  filePath: string | undefined,
  secretValues: readonly string[],
): Buffer | null {
  if (!filePath) return null;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return null;
    const raw = readFileSync(filePath);
    if (holdsCredential(raw.toString("utf8"), secretValues)) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

/**
 * GoF middleware that seals credential-clean execution transcripts (and optional OTLP telemetry)
 * using X25519 + AES-256-GCM without altering the underlying adapter result.
 */
export function withTranscriptSealing(
  options: TranscriptSealingOptions,
): AgentMiddleware {
  const maxBytes = options.maxArtifactBytes ?? MAX_SEALED_ARTIFACT_BYTES;

  return async function transcriptSealingMiddleware(ctx, next) {
    const result = await next(ctx);
    if (options.publicKey.trim() === "") {
      return result;
    }

    const transcriptSource =
      (ctx.metadata.executionFilePath as string | undefined) ??
      (result.ok ? result.value.transcriptPath : undefined);
    const transcriptData = readCleanFile(transcriptSource, ctx.secretValues);
    if (transcriptData === null) {
      return result;
    }

    try {
      const recipient = parseSealPublicKey(options.publicKey);
      const outDir =
        options.outputDir ??
        (transcriptSource ? path.dirname(transcriptSource) : "");
      if (outDir === "") return result;
      mkdirSync(outDir, { recursive: true, mode: PRIVATE_DIR_MODE });

      const sealedTranscript = sealLanePayload({
        publicKey: recipient,
        payloadName: TRANSCRIPT_PAYLOAD_NAME,
        data: zlib.gzipSync(transcriptData),
        runId: options.runId,
        jobId: options.jobId,
      });
      const sealedTranscriptPath = path.join(
        outDir,
        `${TRANSCRIPT_PAYLOAD_NAME}.sealed`,
      );
      writeFileSync(sealedTranscriptPath, sealedTranscript, {
        flag: "wx",
        mode: PRIVATE_FILE_MODE,
      });
      ctx.metadata.sealedTranscriptPath = sealedTranscriptPath;

      const otelPath = ctx.metadata.otelFile as string | undefined;
      const otelData = readCleanFile(otelPath, ctx.secretValues);
      if (otelData !== null) {
        const sealedOtel = sealLanePayload({
          publicKey: recipient,
          payloadName: TELEMETRY_PAYLOAD_NAME,
          data: zlib.gzipSync(otelData),
          runId: options.runId,
          jobId: options.jobId,
        });
        if (sealedTranscript.length + sealedOtel.length <= maxBytes) {
          const sealedOtelPath = path.join(
            outDir,
            `${TELEMETRY_PAYLOAD_NAME}.sealed`,
          );
          writeFileSync(sealedOtelPath, sealedOtel, {
            flag: "wx",
            mode: PRIVATE_FILE_MODE,
          });
          ctx.metadata.sealedOtelPath = sealedOtelPath;
        }
      }
    } catch (error) {
      ctx.metadata.sealingWarning =
        error instanceof Error ? error.message : String(error);
    }

    const sealedTranscriptPath = ctx.metadata.sealedTranscriptPath as
      | string
      | undefined;
    const sealedOtelPath = ctx.metadata.sealedOtelPath as string | undefined;
    if (result.ok && (sealedTranscriptPath || sealedOtelPath)) {
      return ok(
        Object.freeze({
          ...result.value,
          ...(sealedTranscriptPath ? { sealedTranscriptPath } : {}),
          ...(sealedOtelPath ? { sealedOtelPath } : {}),
        }),
      );
    }

    return result;
  };
}
