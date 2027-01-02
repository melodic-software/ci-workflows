const DAY_MS = 86_400_000;

/** Whether an issue or pull request has been closed for the whole retention. An open one never is. */
export function isRetentionOver({ closedAt, retentionDaysAfterClose, now }) {
  if (closedAt === null) return false;
  const closed = Date.parse(closedAt);
  if (Number.isNaN(closed)) throw new Error(`Cannot read the closing time "${closedAt}"`);
  return closed + retentionDaysAfterClose * DAY_MS <= now;
}
