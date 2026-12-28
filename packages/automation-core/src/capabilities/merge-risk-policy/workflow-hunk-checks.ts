import {
  SECURITY_GATE_ACTION_RE,
  UNPINNED_THIRD_PARTY_ACTION_RE,
  VERSION_TAG_REF_RE,
  WORKFLOW_PATH_RE,
  WORKFLOW_USES_GATE_ACTION_RE,
} from "./direction-rules.ts";
import type { DiffHunkSample } from "./types.ts";
import {
  normalizeYamlQuotes,
  stripYamlInlineComment,
  unwrapOuterYamlQuotes,
} from "./yaml-lines.ts";

export interface HunkLineMatch {
  readonly side: "added" | "removed";
  readonly index: number;
}

export function findMatch(
  side: HunkLineMatch["side"],
  lines: readonly string[],
  matches: (line: string) => boolean,
): HunkLineMatch | null {
  const index = lines.findIndex(matches);
  return index < 0 ? null : { side, index };
}

interface IndexedText {
  readonly index: number;
  readonly text: string;
}

const RELATIVE_FOLDER_RE = /^\.{0,2}$/u;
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

const addedAt = (found: IndexedText | undefined): HunkLineMatch | null =>
  found ? { side: "added", index: found.index } : null;

const removedAt = (found: IndexedText | undefined): HunkLineMatch | null =>
  found ? { side: "removed", index: found.index } : null;

function readPinKey(action: string, ref: string): string | null {
  const [owner, name, ...folders] = action.split("/");
  const isUnpinned =
    folders.some((folder) => RELATIVE_FOLDER_RE.test(folder)) ||
    WORKFLOW_PATH_RE.test(folders.join("/"));
  return isUnpinned ? null : `${owner}/${name}@${ref}`;
}

/**
 * Finds an action without a pinned commit. `actions.lock` covers steps only, so a reusable workflow
 * called by branch or tag never counts as pinned.
 */
export function findNewUnpinnedAction(
  hunk: DiffHunkSample,
  pinnedFirstPartyActions: readonly string[] = [],
): HunkLineMatch | null {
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
  for (const [index, line] of hunk.addedLines.entries()) {
    const match = UNPINNED_THIRD_PARTY_ACTION_RE.exec(normalizeYamlQuotes(line));
    if (!match?.[1] || !match[3]) continue;
    const pinKey = readPinKey(match[1], match[3]);
    if (pinKey !== null && pinnedFirstPartyActions.includes(pinKey)) continue;
    const removedRefs = removedRefsByAction.get(match[1].toLowerCase());
    if (!isExemptUnpinnedRefTransition(removedRefs, match[3])) return { side: "added", index };
  }
  return null;
}

function extractIfConditionExpr(line: string): string | null {
  const match = IF_CONDITION_VALUE_RE.exec(stripYamlInlineComment(line));
  if (match === null) return null;
  return unwrapOuterYamlQuotes(match[1] ?? "")
    .replace(/\$\{\{|\}\}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function normalizeExprClause(line: string): string | null {
  const clause = unwrapOuterYamlQuotes(stripYamlInlineComment(line))
    .replace(/\$\{\{|\}\}/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return clause || null;
}

function indexTexts(
  lines: readonly string[],
  read: (line: string) => string | null,
): readonly IndexedText[] {
  return lines.flatMap((line, index) => {
    const text = read(line);
    return text === null ? [] : [{ index, text }];
  });
}

function findUnmatched(
  removed: readonly IndexedText[],
  added: readonly IndexedText[],
  isKept: (removedText: string, addedText: string) => boolean,
): IndexedText | undefined {
  const remaining = [...added];
  return removed.find(({ text }) => {
    const match = remaining.findIndex((candidate) => isKept(text, candidate.text));
    if (match >= 0) remaining.splice(match, 1);
    return match < 0;
  });
}

const isSameText = (removedText: string, addedText: string): boolean => removedText === addedText;

function isExpressionClauseLine(line: string): boolean {
  const clean = stripYamlInlineComment(line).trim();
  if (clean === "" || YAML_KEY_OR_ITEM_RE.test(clean)) return false;
  return MULTILINE_EXPR_CLAUSE_RE.test(clean);
}

function readExpressionClause(line: string): string | null {
  return isExpressionClauseLine(line) ? normalizeExprClause(line) : null;
}

function locateBlockLine(
  lines: readonly string[],
  blockLines: readonly string[],
  found: IndexedText | undefined,
): IndexedText | undefined {
  return found && { ...found, index: lines.indexOf(blockLines[found.index] ?? "") };
}

function findWeakenedExpression(hunk: DiffHunkSample): HunkLineMatch | null {
  const added = indexTexts(hunk.addedLines, readExpressionClause);
  const removed = indexTexts(hunk.removedLines, readExpressionClause);
  return (
    addedAt(added.find(({ text }) => WEAK_MULTILINE_ADD_RE.test(text))) ??
    removedAt(findUnmatched(removed, added, isSameText))
  );
}

function findWeakenedMultilineIfCondition(hunk: DiffHunkSample): HunkLineMatch | null {
  const removedBlock = hunk.removedIfBlockLines ?? [];
  const addedBlock = hunk.addedIfBlockLines ?? [];
  const blockRemoved = indexTexts(removedBlock, normalizeExprClause);
  const blockAdded = indexTexts(addedBlock, normalizeExprClause);
  const weakBlock = blockAdded.find(
    ({ text }) => text.includes("||") || WEAK_IF_TOKEN_RE.test(text),
  );
  const lostBlock = findUnmatched(blockRemoved, blockAdded, isSameText);
  return (
    addedAt(locateBlockLine(hunk.addedLines, addedBlock, weakBlock)) ??
    removedAt(locateBlockLine(hunk.removedLines, removedBlock, lostBlock)) ??
    findWeakenedExpression(hunk)
  );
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

function readPermissionsLine(line: string): string | null {
  const normalized = normalizeYamlQuotes(stripYamlInlineComment(line));
  return PERMISSIONS_LINE_RE.test(normalized) ? normalized : null;
}

function findWeakenedOrRemovedIfCondition(hunk: DiffHunkSample): HunkLineMatch | null {
  const added = indexTexts(hunk.addedLines, extractIfConditionExpr);
  const removed = indexTexts(hunk.removedLines, extractIfConditionExpr);
  return (
    addedAt(added.find(({ text }) => DISABLED_IF_CLAUSE_RE.test(text))) ??
    removedAt(findUnmatched(removed, added, isProvablyNonWeakeningIfReplacement))
  );
}

/**
 * Finds removed or changed `permissions` and `if` lines. It compares them as text: a harmless rewrite
 * is found too, and a gate that moves to another job in the same diff counts as kept.
 */
export function findNetRemovedWorkflowControl(hunk: DiffHunkSample): HunkLineMatch | null {
  const removedPermissions = indexTexts(hunk.removedLines, readPermissionsLine);
  const addedPermissions = indexTexts(hunk.addedLines, readPermissionsLine);
  return (
    removedAt(removedPermissions[addedPermissions.length]) ??
    findWeakenedOrRemovedIfCondition(hunk) ??
    findWeakenedMultilineIfCondition(hunk)
  );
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

export function findNetRemovedGateAction(hunk: DiffHunkSample): HunkLineMatch | null {
  const removed = countGateActions(hunk.removedLines, SECURITY_GATE_ACTION_RE);
  const added = countGateActions(hunk.addedLines, WORKFLOW_USES_GATE_ACTION_RE);
  for (const [token, removedCount] of removed.entries()) {
    if (removedCount <= (added.get(token) ?? 0)) continue;
    const index = hunk.removedLines.findIndex((line) => line.toLowerCase().includes(token));
    return { side: "removed", index };
  }
  return null;
}
