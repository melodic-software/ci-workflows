import {
  SECURITY_GATE_ACTION_RE,
  UNPINNED_THIRD_PARTY_ACTION_RE,
  VERSION_TAG_REF_RE,
  WORKFLOW_PATH_RE,
  WORKFLOW_USES_GATE_ACTION_RE,
} from "./direction-rules.ts";
import type { DiffHunkSample } from "./types.ts";

const PERMISSIONS_LINE_RE = /^\s*(?:-\s*)?permissions\s*:/iu;
const IF_CONDITION_VALUE_RE = /^\s*(?:-\s*)?if\s*:\s*(.*)$/iu;
const YAML_BLOCK_SCALAR_RE = /^[>|][+-]?$/u;
const WEAK_IF_TOKEN_RE =
  /\b(?:always|failure|cancelled)\s*\(\s*\)|(?:^|&&|\|\||\()\s*(?:true|false)\s*(?:$|&&|\|\||\))/iu;
const DISABLED_IF_CLAUSE_RE = /(?:^|&&|\|\||\()\s*false\s*(?:$|&&|\|\||\))/iu;
const YAML_KEY_OR_ITEM_RE = /^\s*(?:(?:-\s*)?[A-Za-z0-9_-]+\s*:|-\s+)/u;
const MULTILINE_EXPR_CLAUSE_RE =
  /^\s*(?:&&|\|\|)|(?:&&|\|\|)\s*$|\b(?:github|needs|vars|inputs|steps|strategy|matrix|runner)\.[A-Za-z0-9_.-]+\b.*(?:==|!=)|(?:==|!=).*\b(?:github|needs|vars|inputs|steps|strategy|matrix|runner)\.[A-Za-z0-9_.-]+\b|\b(?:contains|startsWith|endsWith)\s*\(/iu;
const WEAK_MULTILINE_ADD_RE = /^\s*\|\||\b(?:always|failure|cancelled)\s*\(\s*\)/iu;

export function normalizeYamlQuotes(line: string): string {
  return line.replace(/["']/gu, "");
}

function isUnescapedDoubleQuote(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

function advanceQuotedIndex(line: string, index: number, quote: "'" | '"'): number | null {
  if (line[index] !== quote) return index;
  if (quote === "'" && line[index + 1] === "'") return index + 1;
  if (quote === '"' && !isUnescapedDoubleQuote(line, index)) return index;
  return null;
}

function stripYamlInlineComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      const next = advanceQuotedIndex(line, i, quote);
      if (next === null) quote = null;
      else i = next;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /\s/u.test(line[i - 1] ?? ""))) return line.slice(0, i);
  }
  return line;
}

export function isCronFrequencyReduction(hunk: DiffHunkSample): boolean {
  if (!WORKFLOW_PATH_RE.test(hunk.filename)) return false;
  const addedCrons = hunk.addedLines.filter((line) => /^\s*-\s*cron\s*:/iu.test(line));
  const removedCrons = hunk.removedLines.filter((line) => /^\s*-\s*cron\s*:/iu.test(line));
  if (addedCrons.length === 0 || addedCrons.length !== removedCrons.length) return false;
  const hasMonthlyAdded = addedCrons.every((line) =>
    /['"][0-9]+\s+[0-9]+\s+[0-9]+\s+\*\s+\*['"]/u.test(line),
  );
  const hasWeeklyOrDailyRemoved = removedCrons.every((line) =>
    /['"][0-9*/,-]+\s+[0-9*/,-]+\s+\*\s+\*\s+[0-7*/,-]+['"]/u.test(line),
  );
  return hasMonthlyAdded && hasWeeklyOrDailyRemoved;
}

function isExemptUnpinnedRefTransition(
  removedRefs: Map<string, number> | undefined,
  addedRef: string,
): boolean {
  if (!removedRefs) return false;
  const exactCount = removedRefs.get(addedRef) ?? 0;
  if (exactCount > 0) {
    removedRefs.set(addedRef, exactCount - 1);
    return true;
  }
  if (!VERSION_TAG_REF_RE.test(addedRef)) return false;
  for (const [removedRef, count] of removedRefs.entries()) {
    if (count > 0 && VERSION_TAG_REF_RE.test(removedRef)) {
      removedRefs.set(removedRef, count - 1);
      return true;
    }
  }
  return false;
}

export function hasNewUnpinnedAction(hunk: DiffHunkSample): boolean {
  const removedRefsByAction = new Map<string, Map<string, number>>();
  for (const line of hunk.removedLines) {
    const match = UNPINNED_THIRD_PARTY_ACTION_RE.exec(normalizeYamlQuotes(line));
    if (match?.[1] && match[3]) {
      const action = match[1].toLowerCase();
      const ref = match[3];
      const refs = removedRefsByAction.get(action) ?? new Map<string, number>();
      refs.set(ref, (refs.get(ref) ?? 0) + 1);
      removedRefsByAction.set(action, refs);
    }
  }
  for (const line of hunk.addedLines) {
    const match = UNPINNED_THIRD_PARTY_ACTION_RE.exec(normalizeYamlQuotes(line));
    if (match?.[1] && match[3]) {
      const action = match[1].toLowerCase();
      if (!isExemptUnpinnedRefTransition(removedRefsByAction.get(action), match[3])) {
        return true;
      }
    }
  }
  return false;
}

function unwrapOuterYamlQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return trimmed;
  const first = trimmed[0];
  if (first !== "'" && first !== '"') return trimmed;
  for (let i = 1; i < trimmed.length; i += 1) {
    const next = advanceQuotedIndex(trimmed, i, first);
    if (next === null) {
      if (i !== trimmed.length - 1) return trimmed;
      const inner = trimmed.slice(1, -1);
      return first === "'" ? inner.replace(/''/gu, "'") : inner.replace(/\\"/gu, '"');
    }
    i = next;
  }
  return trimmed;
}

function extractIfConditionExpr(line: string): string | null {
  const match = IF_CONDITION_VALUE_RE.exec(stripYamlInlineComment(line));
  if (match === null) return null;
  return unwrapOuterYamlQuotes(match[1] ?? "")
    .replace(/\$\{\{|\}\}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function normalizeExprClause(line: string): string {
  return unwrapOuterYamlQuotes(stripYamlInlineComment(line))
    .replace(/\$\{\{|\}\}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function hasUnmatchedRemovedClause(
  removedClauses: readonly string[],
  addedClauses: readonly string[],
): boolean {
  const remainingAdded = [...addedClauses];
  for (const removed of removedClauses) {
    const idx = remainingAdded.indexOf(removed);
    if (idx === -1) return true;
    remainingAdded.splice(idx, 1);
  }
  return false;
}

function isExpressionClauseLine(line: string): boolean {
  const clean = stripYamlInlineComment(line).trim();
  if (clean === "" || YAML_KEY_OR_ITEM_RE.test(clean)) return false;
  return MULTILINE_EXPR_CLAUSE_RE.test(clean);
}

function hasWeakenedMultilineIfCondition(hunk: DiffHunkSample): boolean {
  const blockRemoved = (hunk.removedIfBlockLines ?? []).map(normalizeExprClause).filter(Boolean);
  const blockAdded = (hunk.addedIfBlockLines ?? []).map(normalizeExprClause).filter(Boolean);
  if (blockAdded.some((line) => line.includes("||") || WEAK_IF_TOKEN_RE.test(line))) return true;
  if (blockRemoved.length > 0 && hasUnmatchedRemovedClause(blockRemoved, blockAdded)) return true;

  const heuristicRemoved = hunk.removedLines
    .filter(isExpressionClauseLine)
    .map(normalizeExprClause)
    .filter(Boolean);
  const heuristicAdded = hunk.addedLines
    .filter(isExpressionClauseLine)
    .map(normalizeExprClause)
    .filter(Boolean);
  if (heuristicAdded.some((line) => WEAK_MULTILINE_ADD_RE.test(line))) return true;
  return heuristicRemoved.length > 0 && hasUnmatchedRemovedClause(heuristicRemoved, heuristicAdded);
}

function extractConjoinedExtra(removedExpr: string, addedExpr: string): string | null {
  for (const form of [removedExpr, `(${removedExpr})`]) {
    if (addedExpr.startsWith(`${form} && `)) return addedExpr.slice(form.length + 4).trim();
    if (addedExpr.endsWith(` && ${form}`)) return addedExpr.slice(0, -(form.length + 4)).trim();
  }
  return null;
}

function isProvablyNonWeakeningIfReplacement(removedExpr: string, addedExpr: string): boolean {
  if (removedExpr === "" || YAML_BLOCK_SCALAR_RE.test(removedExpr)) return false;
  if (addedExpr === "" || YAML_BLOCK_SCALAR_RE.test(addedExpr)) return false;
  if (addedExpr === removedExpr) return true;
  const extra = extractConjoinedExtra(removedExpr, addedExpr);
  return Boolean(extra && !extra.includes("||") && !WEAK_IF_TOKEN_RE.test(extra));
}

function hasWeakenedOrRemovedIfCondition(hunk: DiffHunkSample): boolean {
  const availableAdded = hunk.addedLines
    .map(extractIfConditionExpr)
    .filter((expr): expr is string => expr !== null);
  if (availableAdded.some((expr) => DISABLED_IF_CLAUSE_RE.test(expr))) return true;
  const removedExprs = hunk.removedLines
    .map(extractIfConditionExpr)
    .filter((expr): expr is string => expr !== null);
  if (removedExprs.length === 0) return false;
  for (const removedExpr of removedExprs) {
    const matchIndex = availableAdded.findIndex((addedExpr) =>
      isProvablyNonWeakeningIfReplacement(removedExpr, addedExpr),
    );
    if (matchIndex === -1) return true;
    availableAdded.splice(matchIndex, 1);
  }
  return false;
}

export function hasNetRemovedWorkflowControl(hunk: DiffHunkSample): boolean {
  const removedPerms = hunk.removedLines.filter((line) =>
    PERMISSIONS_LINE_RE.test(normalizeYamlQuotes(stripYamlInlineComment(line))),
  ).length;
  const addedPerms = hunk.addedLines.filter((line) =>
    PERMISSIONS_LINE_RE.test(normalizeYamlQuotes(stripYamlInlineComment(line))),
  ).length;
  if (removedPerms > addedPerms) return true;
  return hasWeakenedOrRemovedIfCondition(hunk) || hasWeakenedMultilineIfCondition(hunk);
}

function countGateActions(lines: readonly string[], pattern: RegExp): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const match = pattern.exec(normalizeYamlQuotes(stripYamlInlineComment(line)));
    if (match?.[1]) {
      const token = match[1].toLowerCase();
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  return counts;
}

export function hasNetRemovedGateAction(hunk: DiffHunkSample): boolean {
  const removed = countGateActions(hunk.removedLines, SECURITY_GATE_ACTION_RE);
  if (removed.size === 0) return false;
  const added = countGateActions(hunk.addedLines, WORKFLOW_USES_GATE_ACTION_RE);
  for (const [token, removedCount] of removed.entries()) {
    if (removedCount > (added.get(token) ?? 0)) return true;
  }
  return false;
}
