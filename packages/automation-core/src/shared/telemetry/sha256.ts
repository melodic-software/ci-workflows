import { sha256Hex as digestHex } from "#shared/runtime/index.ts";

export function sha256Hex(input: string): string {
  return digestHex(new TextEncoder().encode(input));
}
