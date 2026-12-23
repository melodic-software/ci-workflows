import fs from "node:fs";

export const SYNTHETIC_HEAD_SHA = "e".repeat(40);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeRecordedEntry(entry, indexLabel) {
  if (!isRecord(entry)) {
    throw new Error(`Recorded verdict entry ${indexLabel} must be an object`);
  }
  const caseId = String(entry.caseId ?? entry.id ?? "").trim();
  if (caseId === "") {
    throw new Error(
      `Recorded verdict entry ${indexLabel} must include caseId or id`,
    );
  }
  const verdict = isRecord(entry.verdict) ? entry.verdict : entry;
  return [caseId, verdict];
}

function tryParseSingleJson(raw) {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, value: null };
  }
}

/**
 * Load recorded `merge-risk-classifier` verdicts from either:
 * - a JSON object keyed by case ID (`{ [caseId]: verdict }`),
 * - a JSON array of `{ caseId | id, verdict | ... }` entries, or
 * - a JSONL/NDJSON file with one `{ caseId | id, verdict | ... }` record per line.
 */
export function loadRecordedVerdictsFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (raw === "") {
    return Object.freeze({});
  }
  if (raw.startsWith("{") || raw.startsWith("[")) {
    const single = tryParseSingleJson(raw);
    if (single.ok) {
      if (Array.isArray(single.value)) {
        const mapped = {};
        for (let i = 0; i < single.value.length; i += 1) {
          const [caseId, verdict] = normalizeRecordedEntry(
            single.value[i],
            `#${i + 1}`,
          );
          mapped[caseId] = verdict;
        }
        return Object.freeze(mapped);
      }
      if (isRecord(single.value)) {
        return Object.freeze({ ...single.value });
      }
    }
  }
  const mapped = {};
  const lines = raw.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line === "") continue;
    const [caseId, verdict] = normalizeRecordedEntry(
      JSON.parse(line),
      `line ${i + 1}`,
    );
    mapped[caseId] = verdict;
  }
  return Object.freeze(mapped);
}

/**
 * Deterministic zero-I/O verdict provider replaying `item.simulatedClassifierVerdict`.
 */
export function createDeterministicFixtureProvider({
  expectedHeadSha = SYNTHETIC_HEAD_SHA,
} = {}) {
  return Object.freeze({
    providerId: "deterministic",
    expectedHeadSha,
    resolveVerdict(item) {
      return {
        head_sha: expectedHeadSha,
        ...item.simulatedClassifierVerdict,
      };
    },
  });
}

/**
 * Live-replay verdict provider scoring recorded `merge-risk-classifier` outputs
 * keyed by fixture case ID. Missing verdicts return `null` so the gate fails closed.
 */
export function createRecordedVerdictProvider({
  verdictsByCaseId,
  expectedHeadSha = SYNTHETIC_HEAD_SHA,
} = {}) {
  if (!isRecord(verdictsByCaseId)) {
    throw new Error(
      "createRecordedVerdictProvider requires a verdictsByCaseId map",
    );
  }
  return Object.freeze({
    providerId: "recorded-live",
    expectedHeadSha,
    resolveVerdict(item) {
      if (!Object.hasOwn(verdictsByCaseId, item.id)) {
        return null;
      }
      const recorded = verdictsByCaseId[item.id];
      if (!isRecord(recorded)) {
        return null;
      }
      return recorded;
    },
  });
}
