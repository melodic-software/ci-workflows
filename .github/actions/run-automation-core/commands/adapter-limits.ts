import { DEFAULT_TIMEOUT_MINUTES, SAVE_RESERVE_MINUTES } from "#automation-core/agent-execution";

const MS_PER_MINUTE = 60_000;

export function parsePositiveIntOrDefault(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim();
  if (!/^\d+$/u.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

/** The configured limit, but never so late that the job ends before the next steps have saved the work. */
export function readTimeoutMs(e: NodeJS.ProcessEnv): number {
  const read = parsePositiveIntOrDefault;
  const now = Date.now() / 1000;
  const minutesUsed = (now - read(e.AUTOMATION_INVOKE_JOB_STARTED_AT, now)) / 60;
  const jobMinutes = read(e.AUTOMATION_INVOKE_JOB_TIMEOUT_MINUTES, Number.POSITIVE_INFINITY);
  const minutesLeft = Math.max(1, jobMinutes - SAVE_RESERVE_MINUTES - minutesUsed);
  const minutes = read(e.AUTOMATION_INVOKE_TIMEOUT_MINUTES, DEFAULT_TIMEOUT_MINUTES);
  return Math.round(Math.min(minutes, minutesLeft) * MS_PER_MINUTE);
}
