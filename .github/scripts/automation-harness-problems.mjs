import {
  MAX_TELEMETRY_HARNESS_PROBLEMS,
  sanitizeTelemetryHarnessProblems,
} from "#automation-core/telemetry";

export function parseProblemList(json) {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function mergeHarnessProblems(env, additional, { verifier = false } = {}) {
  const upstream =
    sanitizeTelemetryHarnessProblems(parseProblemList(env.HARNESS_PROBLEMS_JSON)) ?? [];
  const incoming = sanitizeTelemetryHarnessProblems(additional) ?? [];
  const reported = Number(env.HARNESS_PROBLEMS);
  const count = Number.isSafeInteger(reported)
    ? Math.max(reported, upstream.length)
    : upstream.length;
  const unique = new Set(verifier ? [...incoming, ...upstream] : [...upstream, ...incoming]);
  const problems = [...unique].slice(0, MAX_TELEMETRY_HARNESS_PROBLEMS);
  return {
    problems,
    count: verifier ? count + (unique.size - upstream.length) : Math.max(count, unique.size),
    json: problems.length === 0 ? "" : JSON.stringify(problems),
  };
}
