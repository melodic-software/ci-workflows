const DAY_MS = 86_400_000;

/** What the address of a deleted preview answers. A login in front of it makes this `unknown`. */
export type PreviewAddressState = "gone" | "reachable" | "unknown";

export function isPreviewDue(options: {
  readonly closedAt: string | null;
  readonly retentionDaysAfterClose: number;
  readonly now: number;
}): boolean {
  if (options.closedAt === null) return false;
  const closed = Date.parse(options.closedAt);
  if (Number.isNaN(closed)) {
    throw new Error(`Cannot read the closing time "${options.closedAt}"`);
  }
  return closed + options.retentionDaysAfterClose * DAY_MS <= options.now;
}
