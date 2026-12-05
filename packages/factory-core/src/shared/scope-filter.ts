/**
 * Matt `.out-of-scope/` and `SCOPE.md` knowledge-base parser and proposal filter.
 * Prevents discovery scanners and triage from re-proposing previously declined work.
 * Pure TypeScript, zero filesystem/network imports.
 */

import type { ScopeExclusionEntry } from "./policy-types.ts";

function splitList(raw: string): readonly string[] {
  return Object.freeze(
    raw
      .split(",")
      .map((s) => s.trim().replace(/^["'`]|["'`]$/gu, ""))
      .filter(Boolean),
  );
}

function parseOutOfScopeRecord(
  source: string,
  content: string,
): ScopeExclusionEntry | null {
  const ruleIds: string[] = [];
  const pathPrefixes: string[] = [];
  const keywords: string[] = [];
  let reason = "";

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const kv = /^([a-zA-Z_-]+)\s*:\s*(.+)$/u.exec(line);
    if (!kv) continue;
    const key = (kv[1] ?? "").toLowerCase();
    const val = (kv[2] ?? "").trim();
    if (key === "rule" || key === "rule_id" || key === "ruleid") {
      ruleIds.push(...splitList(val));
    } else if (key === "path" || key === "paths" || key === "path_prefix") {
      pathPrefixes.push(...splitList(val));
    } else if (key === "keyword" || key === "keywords" || key === "topics") {
      keywords.push(...splitList(val.toLowerCase()));
    } else if (key === "reason" || key === "decision") {
      reason = val;
    }
  }

  if (
    ruleIds.length === 0 &&
    pathPrefixes.length === 0 &&
    keywords.length === 0
  ) {
    return null;
  }

  return Object.freeze({
    id: source,
    source,
    ruleIds: Object.freeze(ruleIds),
    pathPrefixes: Object.freeze(pathPrefixes),
    keywords: Object.freeze(keywords),
    reason: reason || `excluded by ${source}`,
  });
}

function parseScopeMarkdown(
  source: string,
  content: string,
): ScopeExclusionEntry[] {
  const entries: ScopeExclusionEntry[] = [];
  let inOutOfScopeSection = false;

  for (const [index, rawLine] of content.split(/\r?\n/u).entries()) {
    const line = rawLine.trim();
    if (/^#{1,3}\s+/u.test(line)) {
      inOutOfScopeSection = /out[\s-]+of[\s-]+scope/iu.test(line);
      continue;
    }
    if (!inOutOfScopeSection || !line.startsWith("- ")) continue;
    const bullet = line.slice(2).trim();
    if (bullet === "") continue;
    const codeTokens = [...bullet.matchAll(/`([^`]+)`/gu)].map((m) =>
      String(m[1]).trim(),
    );
    const ruleIds = codeTokens.filter((t) => !t.includes("/"));
    const pathPrefixes = codeTokens.filter((t) => t.includes("/"));
    const words = bullet
      .toLowerCase()
      .replaceAll("`", "")
      .split(/\s+/u)
      .filter((w) => w.length >= 4);

    entries.push(
      Object.freeze({
        id: `${source}#L${index + 1}`,
        source,
        ruleIds: Object.freeze(ruleIds),
        pathPrefixes: Object.freeze(pathPrefixes),
        keywords: Object.freeze(words.slice(0, 6)),
        reason: bullet,
      }),
    );
  }
  return entries;
}

function normalizeScopePath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/^\.?\//u, "")
    .replace(/\/+$/u, "");
}

/**
 * Parse `.out-of-scope/*.md` and `SCOPE.md` entries from an in-memory file map/record,
 * constrained to `scopeMemoryPaths` when provided (empty array disables KB filtering).
 */
export function parseScopeKnowledgeBase(
  files: Readonly<Record<string, string>> | ReadonlyMap<string, string>,
  scopeMemoryPaths: readonly string[] = [".out-of-scope", "SCOPE.md"],
): readonly ScopeExclusionEntry[] {
  const configuredPaths = scopeMemoryPaths
    .map(normalizeScopePath)
    .filter(Boolean);
  if (configuredPaths.length === 0) {
    return Object.freeze([]);
  }

  const pairs: readonly [string, string][] =
    files instanceof Map ? [...files.entries()] : Object.entries(files ?? {});
  const entries: ScopeExclusionEntry[] = [];

  for (const [rawPath, content] of pairs) {
    if (typeof content !== "string" || content.trim() === "") continue;
    const filePath = normalizeScopePath(rawPath);
    const matchesConfigured = configuredPaths.some(
      (cfg) => filePath === cfg || filePath.startsWith(`${cfg}/`),
    );
    if (!matchesConfigured) continue;

    if (filePath === "SCOPE.md" || filePath.endsWith("/SCOPE.md")) {
      entries.push(...parseScopeMarkdown(filePath, content));
    } else if (filePath.endsWith(".md") && !filePath.endsWith("/README.md")) {
      const rec = parseOutOfScopeRecord(filePath, content);
      if (rec) {
        entries.push(rec);
      } else if (configuredPaths.includes(filePath)) {
        entries.push(...parseScopeMarkdown(filePath, content));
      }
    }
  }
  return Object.freeze(entries);
}

export interface ScopeProposalCandidate {
  readonly ruleId?: string;
  readonly path?: string;
  readonly title?: string;
  readonly message?: string;
}

export interface ScopeMatchDecision {
  readonly excluded: boolean;
  readonly matchedEntry?: ScopeExclusionEntry;
  readonly reason?: string;
}

/**
 * Check whether a proposed scanner finding or triage item matches declined `.out-of-scope/`
 * or `SCOPE.md` memory.
 */
export function matchOutOfScopeProposal(
  candidate: ScopeProposalCandidate,
  entries: readonly ScopeExclusionEntry[],
): ScopeMatchDecision {
  const ruleId = (candidate.ruleId ?? "").trim();
  const targetPath = (candidate.path ?? "").trim();
  const haystack =
    `${candidate.title ?? ""} ${candidate.message ?? ""}`.toLowerCase();

  for (const entry of entries) {
    if (ruleId !== "" && entry.ruleIds.includes(ruleId)) {
      return Object.freeze({
        excluded: true,
        matchedEntry: entry,
        reason: `rule "${ruleId}" declined in ${entry.source}: ${entry.reason}`,
      });
    }
    if (
      targetPath !== "" &&
      entry.pathPrefixes.some((prefix) => targetPath.startsWith(prefix))
    ) {
      return Object.freeze({
        excluded: true,
        matchedEntry: entry,
        reason: `path "${targetPath}" declined in ${entry.source}: ${entry.reason}`,
      });
    }
    if (
      entry.keywords.length > 0 &&
      haystack.trim() !== "" &&
      entry.keywords.every((kw) => haystack.includes(kw))
    ) {
      return Object.freeze({
        excluded: true,
        matchedEntry: entry,
        reason: `topic declined in ${entry.source}: ${entry.reason}`,
      });
    }
  }
  return Object.freeze({ excluded: false });
}
