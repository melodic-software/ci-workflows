/**
 * Standalone JSON payload readers for `run-automation-core` subcommands.
 */

import { readFileSync } from "node:fs";

export function readPayload(
  payloadFile: string | undefined,
  inlinePayload: unknown = undefined,
): Record<string, unknown> {
  if (inlinePayload !== undefined) {
    if (
      inlinePayload === null ||
      typeof inlinePayload !== "object" ||
      Array.isArray(inlinePayload)
    ) {
      throw new Error("payload-file must contain a JSON object");
    }
    return inlinePayload as Record<string, unknown>;
  }
  if (!payloadFile) {
    throw new Error("payload-file is required for this subcommand");
  }
  const parsed = JSON.parse(readFileSync(payloadFile, "utf8")) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("payload-file must contain a JSON object");
  }
  return parsed as Record<string, unknown>;
}

export function readOptionalPayload(
  payloadFile: string | undefined,
  inlinePayload: unknown = undefined,
): Record<string, unknown> {
  if (inlinePayload !== undefined) {
    return readPayload(undefined, inlinePayload);
  }
  return payloadFile ? readPayload(payloadFile) : {};
}
