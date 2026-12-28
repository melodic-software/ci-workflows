import { extractZipJsonlEntries } from "./automation-zip-jsonl.mjs";

const COST_ATTR_KEYS = new Set(["automation.cost_usd", "gen_ai.usage.cost_usd"]);
const CACHE_READ_ATTR_KEYS = new Set([
  "gen_ai.usage.cache_read_input_tokens",
  "gen_ai.usage.cache_read.input_tokens",
]);

function readNonNegNumber(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

function readNonNegInt(value) {
  return Math.trunc(readNonNegNumber(value));
}

function parseJsonlObjects(text) {
  const records = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed);
      }
    } catch {}
  }
  return records;
}

export function emptyUsage() {
  return {
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    harnessProblems: [],
    harnessProblemsCount: 0,
  };
}

function appendUniqueProblems(target, items) {
  if (!Array.isArray(items)) return;
  const seen = new Set(target.harnessProblems);
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed !== "" && !seen.has(trimmed)) {
      seen.add(trimmed);
      target.harnessProblems.push(trimmed);
    }
  }
}

export function addUsage(target, delta) {
  target.costUsd += readNonNegNumber(delta.costUsd);
  target.inputTokens += readNonNegInt(delta.inputTokens);
  target.outputTokens += readNonNegInt(delta.outputTokens);
  target.cacheReadTokens += readNonNegInt(delta.cacheReadTokens);
  appendUniqueProblems(target, delta.harnessProblems);
  const deltaCount = Math.max(
    readNonNegInt(delta.harnessProblemsCount),
    Array.isArray(delta.harnessProblems) ? delta.harnessProblems.length : 0,
  );
  target.harnessProblemsCount = Math.max(
    target.harnessProblemsCount,
    deltaCount,
    target.harnessProblems.length,
  );
}

function readOtlpAttrValue(raw) {
  if (!raw || typeof raw !== "object") return 0;
  if (raw.doubleValue !== undefined) return readNonNegNumber(raw.doubleValue);
  if (raw.intValue !== undefined) return readNonNegNumber(raw.intValue);
  return 0;
}

function applySpanAttribute(usage, attr) {
  const key = attr?.key;
  if (key === "automation.harness_problems") {
    const rawStr = typeof attr?.value?.stringValue === "string" ? attr.value.stringValue : "";
    if (rawStr.startsWith("[")) {
      try {
        const parsed = JSON.parse(rawStr);
        appendUniqueProblems(usage, parsed);
      } catch {}
    }
    return;
  }
  const val = readOtlpAttrValue(attr?.value);
  if (COST_ATTR_KEYS.has(key)) {
    usage.costUsd += val;
  } else if (key === "gen_ai.usage.input_tokens") {
    usage.inputTokens += Math.trunc(val);
  } else if (key === "gen_ai.usage.output_tokens") {
    usage.outputTokens += Math.trunc(val);
  } else if (CACHE_READ_ATTR_KEYS.has(key)) {
    usage.cacheReadTokens += Math.trunc(val);
  } else if (key === "automation.harness_problems_count") {
    usage.harnessProblemsCount = Math.max(usage.harnessProblemsCount, Math.trunc(val));
  }
}

function listSpansFromRecord(record) {
  const resourceSpans = Array.isArray(record.resourceSpans) ? record.resourceSpans : [];
  return resourceSpans.flatMap((rs) =>
    (Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : []).flatMap((ss) =>
      Array.isArray(ss?.spans) ? ss.spans : [],
    ),
  );
}

function extractSpanUsage(record) {
  const usage = emptyUsage();
  let found = false;
  for (const span of listSpansFromRecord(record)) {
    const attrs = Array.isArray(span?.attributes) ? span.attributes : [];
    if (attrs.length === 0) continue;
    found = true;
    for (const attr of attrs) {
      applySpanAttribute(usage, attr);
    }
  }
  return found ? usage : null;
}

function extractLifecycleEventUsage(rec) {
  if (
    rec.schemaVersion !== 1 ||
    !rec.dispatchMetadata ||
    typeof rec.dispatchMetadata !== "object"
  ) {
    return null;
  }
  const meta = rec.dispatchMetadata;
  const usage = meta.usage && typeof meta.usage === "object" ? meta.usage : {};
  return {
    eventId: typeof rec.eventId === "string" ? rec.eventId : "",
    delta: {
      costUsd: meta.costUsd,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      harnessProblems: Array.isArray(meta.harnessProblems) ? meta.harnessProblems : undefined,
      harnessProblemsCount: meta.harnessProblemsCount,
    },
  };
}

function extractLifecycleUsage(records) {
  const totals = emptyUsage();
  const seenEventIds = new Set();
  let found = false;
  for (const rec of records) {
    const parsed = extractLifecycleEventUsage(rec);
    if (parsed === null) continue;
    if (parsed.eventId && seenEventIds.has(parsed.eventId)) continue;
    if (parsed.eventId) seenEventIds.add(parsed.eventId);
    found = true;
    addUsage(totals, parsed.delta);
  }
  return found ? totals : null;
}

export function extractUsageFromOtelArchive(raw) {
  const entries = extractZipJsonlEntries(raw);
  if (entries.length === 0) return null;
  const lifecycleEntries = entries.filter((e) =>
    /(?:^|\/)lifecycle-event\.v1\.jsonl$/u.test(e.name),
  );
  const preferredEntries = lifecycleEntries.length > 0 ? lifecycleEntries : entries;
  const preferredRecords = preferredEntries.flatMap((e) => parseJsonlObjects(e.text));
  const lifecycleUsage = extractLifecycleUsage(preferredRecords);
  if (lifecycleUsage !== null) return lifecycleUsage;

  const spanTotals = emptyUsage();
  let parsedAnySpan = false;
  for (const rec of preferredRecords) {
    const spanUsage = extractSpanUsage(rec);
    if (spanUsage !== null) {
      parsedAnySpan = true;
      addUsage(spanTotals, spanUsage);
    }
  }
  return parsedAnySpan ? spanTotals : null;
}
