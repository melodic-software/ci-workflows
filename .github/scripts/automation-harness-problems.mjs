import {
  deduplicateHarnessProblems,
  MAX_TELEMETRY_HARNESS_PROBLEMS,
  sanitizeTelemetryHarnessProblems,
} from "#automation-core/telemetry";

function parseProblemList(json) {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function mergeHarnessProblems(env, additional) {
  const upstream =
    sanitizeTelemetryHarnessProblems(parseProblemList(env.HARNESS_PROBLEMS_JSON)) ?? [];
  const incoming = sanitizeTelemetryHarnessProblems(additional) ?? [];
  const reported = Number(env.HARNESS_PROBLEMS?.trim() || Number.NaN);
  const count = Number.isSafeInteger(reported)
    ? Math.max(reported, upstream.length)
    : upstream.length;
  const unique = deduplicateHarnessProblems([...upstream, ...incoming]);
  if (!Number.isSafeInteger(reported) && unique.length === 0) {
    return { problems: [], count: undefined, json: "" };
  }
  const problems = unique.slice(0, MAX_TELEMETRY_HARNESS_PROBLEMS);
  return {
    problems,
    count: Math.max(count, unique.length),
    json: problems.length === 0 ? "" : JSON.stringify(problems),
  };
}
