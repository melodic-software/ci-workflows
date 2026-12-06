/**
 * Pure Policy Helper: formats and parses PR unblock round markers, trusting only
 * authorized automation bots when author metadata is present.
 * Zero Node builtins, zero I/O.
 */

import { SHA_PATTERN } from "../../shared/constants.mjs";

const ROUND_MARKER_REGEX =
  /<!--\s*factory-unblock-round:\s*(\d+)\s+head=([0-9a-f]{40})\s*-->/giu;
const TRUSTED_MARKER_BOTS = new Set([
  "github-actions",
  "melodic-automation-lanes",
]);

export interface UnblockComment {
  readonly body?: unknown;
  readonly authorLogin?: unknown;
  readonly authorType?: unknown;
  readonly user?: { readonly login?: unknown; readonly type?: unknown } | null;
}

function isTrustedMarkerComment(
  item: UnblockComment | string | unknown,
): boolean {
  if (!item || typeof item !== "object") return true;
  const record = item as UnblockComment;
  const userObj =
    record.user && typeof record.user === "object" ? record.user : null;
  const rawLogin = userObj?.login ?? record.authorLogin;
  const rawType = userObj?.type ?? record.authorType;
  if (rawLogin === undefined && userObj === null && rawType === undefined) {
    return true;
  }
  const baseLogin = String(rawLogin ?? "")
    .trim()
    .replace(/\[bot\]$/iu, "")
    .toLowerCase();
  if (!TRUSTED_MARKER_BOTS.has(baseLogin)) return false;
  if (rawType !== undefined && String(rawType) !== "Bot") return false;
  return true;
}

/**
 * Format the HTML marker embedded in PR comments after each unblock attempt.
 */
export function formatUnblockRoundMarker({
  round,
  headSha,
}: {
  readonly round: number;
  readonly headSha: string;
}): string {
  const safeRound =
    typeof round === "number" && Number.isInteger(round) && round > 0
      ? round
      : 1;
  const sha = String(headSha ?? "")
    .trim()
    .toLowerCase();
  return `<!-- factory-unblock-round: ${safeRound} head=${sha} -->`;
}

export interface ParsedUnblockRoundMarkers {
  readonly totalRounds: number;
  readonly highestRound: number;
  readonly attemptedHeads: readonly string[];
  readonly lastHeadSha: string | null;
}

/**
 * Parse prior unblock attempt markers from PR comment strings or `{ body }` objects.
 */
export function parseUnblockRoundMarkers(
  comments: readonly (string | UnblockComment)[] | undefined,
): ParsedUnblockRoundMarkers {
  if (!Array.isArray(comments)) {
    return Object.freeze({
      totalRounds: 0,
      highestRound: 0,
      attemptedHeads: Object.freeze([]),
      lastHeadSha: null,
    });
  }
  let totalRounds = 0;
  let highestRound = 0;
  const attemptedHeads: string[] = [];
  const seenHeads = new Set<string>();
  let lastHeadSha: string | null = null;

  for (const item of comments) {
    if (!isTrustedMarkerComment(item)) continue;
    const body =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && "body" in item
          ? String(item.body ?? "")
          : "";
    if (body === "") continue;
    for (const match of body.matchAll(ROUND_MARKER_REGEX)) {
      const round = Number.parseInt(match[1] ?? "0", 10);
      const sha = String(match[2] ?? "").toLowerCase();
      totalRounds += 1;
      if (Number.isInteger(round) && round > highestRound) {
        highestRound = round;
      }
      if (SHA_PATTERN.test(sha)) {
        lastHeadSha = sha;
        if (!seenHeads.has(sha)) {
          seenHeads.add(sha);
          attemptedHeads.push(sha);
        }
      }
    }
  }

  return Object.freeze({
    totalRounds,
    highestRound,
    attemptedHeads: Object.freeze(attemptedHeads),
    lastHeadSha,
  });
}
