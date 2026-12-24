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
    throw new Error(`Recorded verdict entry ${indexLabel} must include caseId or id`);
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

function readJsonLines(raw) {
  return raw
    .split(/\r?\n/u)
    .map((line, index) => ({ text: line.trim(), label: `line ${index + 1}` }))
    .filter(({ text }) => text !== "")
    .map(({ text, label }) => normalizeRecordedEntry(JSON.parse(text), label));
}

function readRecordedEntries(raw) {
  const single = tryParseSingleJson(raw);
  if (single.ok && Array.isArray(single.value)) {
    return single.value.map((entry, index) => normalizeRecordedEntry(entry, `#${index + 1}`));
  }
  return single.ok && isRecord(single.value) ? Object.entries(single.value) : readJsonLines(raw);
}

export function loadRecordedVerdictsFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  return Object.freeze(Object.fromEntries(readRecordedEntries(raw)));
}

export function createDeterministicFixtureProvider({ expectedHeadSha = SYNTHETIC_HEAD_SHA } = {}) {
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

export function createRecordedVerdictProvider({
  verdictsByCaseId,
  expectedHeadSha = SYNTHETIC_HEAD_SHA,
} = {}) {
  if (!isRecord(verdictsByCaseId)) {
    throw new Error("createRecordedVerdictProvider requires a verdictsByCaseId map");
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
