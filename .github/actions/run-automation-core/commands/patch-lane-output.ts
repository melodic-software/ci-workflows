/**
 * Result reading and document writing shared by the `simplify-code` and `tidy-code` lanes.
 */

import { existsSync, readFileSync } from "node:fs";

import { nonBlankString, writeTextFile } from "./payload.ts";

type LanePayload = Readonly<Record<string, unknown>>;

export function wantsResultEvaluation(payload: LanePayload): boolean {
  const mode = String(payload.mode ?? "").trim();
  const hasOutput =
    payload.rawOutput !== undefined ||
    nonBlankString(payload.structuredOutputFile) !== undefined;
  return mode === "evaluate-result" || (mode === "" && hasOutput);
}

export function readRawLaneOutput(payload: LanePayload): unknown {
  if (payload.rawOutput !== undefined) return payload.rawOutput;
  const outputFile = nonBlankString(payload.structuredOutputFile)?.trim();
  return outputFile !== undefined && existsSync(outputFile)
    ? JSON.parse(readFileSync(outputFile, "utf8"))
    : undefined;
}

export function writeLaneDocuments(
  payload: LanePayload,
  documents: { readonly prBody: string; readonly stickyComment: string },
): void {
  const prBodyFile = nonBlankString(payload.prBodyFile);
  if (prBodyFile !== undefined && documents.prBody !== "") {
    writeTextFile(prBodyFile, documents.prBody);
  }
  const stickyCommentFile = nonBlankString(payload.stickyCommentFile);
  if (stickyCommentFile !== undefined) {
    writeTextFile(stickyCommentFile, documents.stickyComment);
  }
}
