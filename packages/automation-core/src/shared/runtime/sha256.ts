import { createHash } from "node:crypto";

const MIN_SHORT_HEX_LENGTH = 4;
const FULL_SHA256_HEX_LENGTH = 64;

export function sha256Hex(input: string | Uint8Array): string {
  const hasher = createHash("sha256");
  hasher.update(input);
  return hasher.digest("hex");
}

export function sha256ShortHex(input: string | Uint8Array, length = 8): string {
  const clamped = Math.max(
    MIN_SHORT_HEX_LENGTH,
    Math.min(FULL_SHA256_HEX_LENGTH, Math.trunc(length)),
  );
  return sha256Hex(input).slice(0, clamped);
}
