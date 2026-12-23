/**
 * Step 2 middleware and X25519 + HKDF-SHA256 + AES-256-GCM transcript sealing helpers
 * operating exclusively on scrubbed transcripts and OTLP files.
 */

import crypto, { type KeyObject } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SecurityGuardError } from "#shared/kernel/index.ts";
import { SEAL_ALGORITHM_ID, SEAL_FORMAT_VERSION } from "../constants.ts";
import { writeIsolatedOutputFile } from "../security.ts";
import type { ExecutionMiddleware } from "./types.ts";

const SEAL_HKDF_INFO = Buffer.from("automation-seal/v1", "utf8");

export interface SealedEnvelope {
  readonly version: 1;
  readonly algorithm: typeof SEAL_ALGORITHM_ID;
  readonly epk: string;
  readonly salt: string;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

/** Parses a PEM or base64 SPKI X25519 public key into a Node `KeyObject`. */
export function parseSealPublicKey(rawKey: string | KeyObject): KeyObject {
  if (typeof rawKey !== "string") {
    if (rawKey.asymmetricKeyType !== "x25519") {
      throw new SecurityGuardError(
        "SEAL_KEY_INVALID",
        "seal public key must use x25519",
      );
    }
    return rawKey;
  }
  const trimmed = rawKey.trim();
  if (trimmed === "") {
    throw new SecurityGuardError(
      "SEAL_KEY_INVALID",
      "seal public key cannot be empty",
    );
  }
  let parsed: KeyObject;
  try {
    parsed = trimmed.startsWith("-----BEGIN")
      ? crypto.createPublicKey(trimmed)
      : crypto.createPublicKey({
          key: Buffer.from(trimmed, "base64"),
          format: "der",
          type: "spki",
        });
  } catch {
    throw new SecurityGuardError(
      "SEAL_KEY_INVALID",
      "invalid X25519 SPKI public key format",
    );
  }
  if (parsed.asymmetricKeyType !== "x25519") {
    throw new SecurityGuardError(
      "SEAL_KEY_INVALID",
      "seal public key must use x25519",
    );
  }
  return parsed;
}

function deriveSealKey(sharedSecret: Buffer, salt: Buffer): Buffer {
  return Buffer.from(
    crypto.hkdfSync("sha256", sharedSecret, salt, SEAL_HKDF_INFO, 32),
  );
}

/** Encrypts plaintext via ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM. */
export function sealLanePayload(
  plaintext: string | Buffer,
  recipientKey: string | KeyObject,
): SealedEnvelope {
  const publicKey = parseSealPublicKey(recipientKey);
  const ephemeral = crypto.generateKeyPairSync("x25519");
  const sharedSecret = crypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey,
  });
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const derivedKey = deriveSealKey(sharedSecret, salt);
  const cipher = crypto.createCipheriv("aes-256-gcm", derivedKey, iv);
  cipher.setAAD(SEAL_HKDF_INFO);

  const inputBytes =
    typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  const ciphertext = Buffer.concat([cipher.update(inputBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  const epkDer = ephemeral.publicKey.export({ format: "der", type: "spki" });

  return Object.freeze({
    version: SEAL_FORMAT_VERSION as 1,
    algorithm: SEAL_ALGORITHM_ID,
    epk: epkDer.toString("base64"),
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  });
}

/** Alias preserving semantic naming for transcript sealing callers. */
export const sealTranscriptPayload = sealLanePayload;

/** Decrypts a `SealedEnvelope` using the matching X25519 private key. */
export function unsealLanePayload(
  envelope: SealedEnvelope,
  recipientPrivateKey: string | KeyObject,
): Buffer {
  const privateKey =
    typeof recipientPrivateKey === "string"
      ? crypto.createPrivateKey(recipientPrivateKey)
      : recipientPrivateKey;
  const epk = crypto.createPublicKey({
    key: Buffer.from(envelope.epk, "base64"),
    format: "der",
    type: "spki",
  });
  const sharedSecret = crypto.diffieHellman({ privateKey, publicKey: epk });
  const derivedKey = deriveSealKey(
    sharedSecret,
    Buffer.from(envelope.salt, "base64"),
  );
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    derivedKey,
    Buffer.from(envelope.iv, "base64"),
  );
  decipher.setAAD(SEAL_HKDF_INFO);
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, "base64")),
    decipher.final(),
  ]);
}

function sealArtifactFile(
  outputDir: string,
  sourcePath: string | undefined,
  targetFileName: string,
  publicKey: KeyObject,
): string | undefined {
  if (sourcePath === undefined || !fs.existsSync(sourcePath)) {
    return undefined;
  }
  const plaintext = fs.readFileSync(sourcePath, "utf8");
  const sealed = sealLanePayload(plaintext, publicKey);
  return writeIsolatedOutputFile(
    outputDir,
    path.join(outputDir, targetFileName),
    JSON.stringify(sealed, null, 2),
    0o600,
  );
}

export const withTranscriptSealing: ExecutionMiddleware = async (ctx, next) => {
  await next();

  if (ctx.sealPublicKey === undefined || ctx.sealPublicKey.trim() === "") {
    return;
  }
  if (ctx.outcome === undefined) {
    return;
  }
  const publicKey = parseSealPublicKey(ctx.sealPublicKey);
  const sealedTranscriptPath = sealArtifactFile(
    ctx.outputDir,
    ctx.outcome.transcriptPath,
    "transcript.sealed.json",
    publicKey,
  );
  const sealedOtelPath = sealArtifactFile(
    ctx.outputDir,
    ctx.outcome.otelFile,
    "otel.sealed.json",
    publicKey,
  );

  ctx.outcome = Object.freeze({
    ...ctx.outcome,
    ...(sealedTranscriptPath !== undefined ? { sealedTranscriptPath } : {}),
    ...(sealedOtelPath !== undefined ? { sealedOtelPath } : {}),
  });
  if (
    ctx.runResult !== undefined &&
    (sealedTranscriptPath !== undefined || sealedOtelPath !== undefined)
  ) {
    ctx.runResult = Object.freeze({
      ...ctx.runResult,
      artifacts: Object.freeze({
        ...ctx.runResult.artifacts,
        ...(sealedTranscriptPath !== undefined ? { sealedTranscriptPath } : {}),
        ...(sealedOtelPath !== undefined ? { sealedOtelPath } : {}),
      }),
    });
    writeIsolatedOutputFile(
      ctx.outputDir,
      path.join(ctx.outputDir, "run-result.v1.json"),
      JSON.stringify(ctx.runResult, null, 2),
      0o600,
    );
  }
};
