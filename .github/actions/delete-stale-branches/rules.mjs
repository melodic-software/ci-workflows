const LANE_BRANCH = /^work-resolve-issue\/issue-([1-9][0-9]*)-[1-9][0-9]*-[1-9][0-9]*$/u;
const DEFAULT_MAX_DELETES = 25;

export function maxDeletes(raw) {
  if (raw === undefined || raw === "") return DEFAULT_MAX_DELETES;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 100 ? value : DEFAULT_MAX_DELETES;
}

const EXCLUDED_PREFIXES = ["release/", "dependabot/", "gh-readonly-queue/"];

export function excluded(name, defaultBranch) {
  if (name === defaultBranch) return "the default branch";
  const prefix = EXCLUDED_PREFIXES.find((p) => name.startsWith(p));
  return prefix ? `a ${prefix}* branch` : null;
}

export function laneIssue(name) {
  const match = LANE_BRANCH.exec(String(name ?? ""));
  return match ? Number(match[1]) : null;
}

export const lastPull = (pulls) =>
  [...pulls].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] ?? null;
