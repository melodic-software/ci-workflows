import { sha256Hex as digestHex } from "#shared/runtime/index.ts";

/** Computes a lowercase hexadecimal SHA-256 digest of a UTF-8 string. */
export function sha256Hex(input: string): string {
  return digestHex(new TextEncoder().encode(input));
}
