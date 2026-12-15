import type {
  CollectorErrorEntry,
  CollectorMetadata,
} from "../../shared/types.ts";
import { extractRecordTimestampMs } from "./telemetry-since.ts";

function latestSourceEvent(records: readonly Record<string, unknown>[]) {
  let latest: number | null = null;
  for (const record of records) {
    if (
      record.kind === "concurrency-sample" ||
      record.kind === "main-branch-coverage" ||
      record.kind === "pr-ci-hold"
    )
      continue;
    const time = extractRecordTimestampMs(record);
    if (time !== null && (latest === null || time > latest)) latest = time;
  }
  return latest === null
    ? {}
    : { latestEventAt: new Date(latest).toISOString() };
}

export function startCollection(startedAt: string) {
  const started = performance.now();
  const durationsMs: Record<string, number> = {};
  let last = started;
  function mark(phase: string) {
    const next = performance.now();
    durationsMs[phase] = Math.round(next - last);
    last = next;
  }
  function finish(input: {
    completedAt: string;
    lastSuccessAt: string | undefined;
    sinceCutoffMs: number | null;
    cacheEntries: number;
    limits: CollectorErrorEntry[];
    records: readonly Record<string, unknown>[];
  }): Partial<CollectorMetadata> {
    const {
      completedAt,
      lastSuccessAt,
      sinceCutoffMs,
      cacheEntries,
      limits,
      records,
    } = input;
    mark("Aggregation");
    durationsMs.Total = Math.round(performance.now() - started);
    return {
      ...latestSourceEvent(records),
      startedAt,
      completedAt,
      ...(lastSuccessAt ? { lastSuccessAt } : {}),
      ...(sinceCutoffMs !== null
        ? { since: new Date(sinceCutoffMs).toISOString() }
        : {}),
      cacheEntries,
      historyLimits: Object.freeze(
        limits.sort(
          (a, b) =>
            a.repository.localeCompare(b.repository) ||
            a.message.localeCompare(b.message),
        ),
      ),
      durationsMs: Object.freeze(durationsMs),
    };
  }
  return { mark, finish };
}
