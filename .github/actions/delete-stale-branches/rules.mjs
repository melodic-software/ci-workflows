const LANE_BRANCH =
  /^work-resolve-issue\/issue-([1-9][0-9]*)-[1-9][0-9]*-[1-9][0-9]*$/u;
const DEFAULT_MAX_DELETES = 25;

export function maxDeletes(raw) {
  if (raw === undefined || raw === "") return DEFAULT_MAX_DELETES;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 100
    ? value
    : DEFAULT_MAX_DELETES;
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

export function linkedIssues(body, repo) {
  const escaped = repo.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const ref = `(?:#|${escaped}#|https://github\\.com/${escaped}/issues/)([1-9][0-9]*)\\b`;
  const pattern = new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\\b:?\\s+${ref}`,
    "giu",
  );
  return [
    ...new Set(
      [...String(body ?? "").matchAll(pattern)].map((m) => Number(m[1])),
    ),
  ];
}

export const lastPull = (pulls) =>
  [...pulls].sort((a, b) =>
    String(b.created_at).localeCompare(String(a.created_at)),
  )[0] ?? null;
