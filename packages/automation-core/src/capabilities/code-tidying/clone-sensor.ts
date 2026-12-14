/**
 * Pure zero-I/O advisory duplicate/clone sensor (D8).
 * Uses alpha-normalized structural token windows with strict minimum mass,
 * declaration/import boilerplate suppression, and fixture/test exclusions to keep
 * false positives below 10%. Never produces blocking findings.
 */

import {
  type IndexedToken,
  isCloneScanEligiblePath,
  isLowSignalCloneWindow,
  tokenizeSourceForClones,
} from "./clone-tokenizer.ts";

export { isCloneScanEligiblePath };

export interface CloneSourceFile {
  readonly path: string;
  readonly content: string;
}

export interface CloneDetectionOptions {
  readonly minTokens?: number | undefined;
  readonly minLines?: number | undefined;
  readonly maxClones?: number | undefined;
}

export interface AdvisoryCloneCandidate {
  readonly id: string;
  readonly leftFile: string;
  readonly leftStartLine: number;
  readonly leftEndLine: number;
  readonly rightFile: string;
  readonly rightStartLine: number;
  readonly rightEndLine: number;
  readonly tokenCount: number;
  readonly lineCount: number;
  readonly advisoryOnly: true;
  readonly summary: string;
}

export interface CloneDetectionResult {
  readonly advisoryOnly: true;
  readonly blocking: false;
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly clones: readonly AdvisoryCloneCandidate[];
  readonly summary: string;
}

interface RawMatchSpan {
  readonly fileIndex: number;
  readonly tokenOffset: number;
  readonly startLine: number;
  readonly endLine: number;
}

function buildCanonicalWindowKey(
  windowTokens: readonly IndexedToken[],
): string {
  const idMap = new Map<string, string>();
  let nextSlot = 0;
  const normalized: string[] = [];
  for (const tok of windowTokens) {
    if (tok.kind === "id") {
      let alias = idMap.get(tok.text);
      if (alias === undefined) {
        alias = `V${nextSlot}`;
        nextSlot += 1;
        idMap.set(tok.text, alias);
      }
      normalized.push(alias);
    } else {
      normalized.push(tok.text);
    }
  }
  return normalized.join("\u0001");
}

function indexWindows(
  tokenized: readonly {
    readonly path: string;
    readonly tokens: readonly IndexedToken[];
  }[],
  minTokens: number,
  minLines: number,
): Map<string, RawMatchSpan[]> {
  const buckets = new Map<string, RawMatchSpan[]>();
  for (let fileIndex = 0; fileIndex < tokenized.length; fileIndex += 1) {
    const entry = tokenized[fileIndex];
    if (!entry || entry.tokens.length < minTokens) continue;
    let prevLine = -1;
    for (let i = 0; i <= entry.tokens.length - minTokens; i += 1) {
      const startTok = entry.tokens[i];
      if (!startTok || startTok.line === prevLine) continue;
      prevLine = startTok.line;
      const slice = entry.tokens.slice(i, i + minTokens);
      const endTok = slice[slice.length - 1];
      if (!endTok || endTok.line - startTok.line + 1 < minLines) continue;
      if (isLowSignalCloneWindow(slice)) continue;
      const key = buildCanonicalWindowKey(slice);
      const list = buckets.get(key) ?? [];
      list.push({
        fileIndex,
        tokenOffset: i,
        startLine: startTok.line,
        endLine: endTok.line,
      });
      buckets.set(key, list);
    }
  }
  return buckets;
}

function measureMaximalMatch(
  leftTokens: readonly IndexedToken[],
  leftStart: number,
  rightTokens: readonly IndexedToken[],
  rightStart: number,
): number {
  let len = 0;
  const leftId = new Map<string, string>();
  const rightId = new Map<string, string>();
  let nextSlot = 0;
  while (
    leftStart + len < leftTokens.length &&
    rightStart + len < rightTokens.length
  ) {
    const a = leftTokens[leftStart + len];
    const b = rightTokens[rightStart + len];
    if (!a || !b || a.kind !== b.kind) break;
    if (a.kind === "id") {
      let aNorm = leftId.get(a.text);
      let bNorm = rightId.get(b.text);
      if (aNorm === undefined && bNorm === undefined) {
        const tag = `V${nextSlot}`;
        nextSlot += 1;
        aNorm = tag;
        bNorm = tag;
        leftId.set(a.text, tag);
        rightId.set(b.text, tag);
      } else if (aNorm !== bNorm) {
        break;
      }
    } else if (a.text !== b.text) {
      break;
    }
    len += 1;
  }
  return len;
}

function overlapsExisting(
  accepted: readonly AdvisoryCloneCandidate[],
  leftFile: string,
  leftStart: number,
  rightFile: string,
  rightStart: number,
): boolean {
  return accepted.some(
    (c) =>
      c.leftFile === leftFile &&
      c.rightFile === rightFile &&
      leftStart >= c.leftStartLine &&
      leftStart <= c.leftEndLine &&
      rightStart >= c.rightStartLine &&
      rightStart <= c.rightEndLine,
  );
}

function compareAndBuildClone(params: {
  readonly eligible: readonly {
    readonly path: string;
    readonly tokens: readonly IndexedToken[];
  }[];
  readonly first: RawMatchSpan;
  readonly second: RawMatchSpan;
  readonly candidates: readonly AdvisoryCloneCandidate[];
  readonly minTokens: number;
  readonly minLines: number;
}): AdvisoryCloneCandidate | null {
  if (
    params.first.fileIndex === params.second.fileIndex &&
    Math.abs(params.second.tokenOffset - params.first.tokenOffset) <
      params.minTokens
  ) {
    return null;
  }
  const leftEntry = params.eligible[params.first.fileIndex];
  const rightEntry = params.eligible[params.second.fileIndex];
  if (!leftEntry || !rightEntry) return null;
  const leftFirst = leftEntry.path.localeCompare(rightEntry.path) <= 0;
  const lEntry = leftFirst ? leftEntry : rightEntry;
  const rEntry = leftFirst ? rightEntry : leftEntry;
  const lSpan = leftFirst ? params.first : params.second;
  const rSpan = leftFirst ? params.second : params.first;
  if (
    overlapsExisting(
      params.candidates,
      lEntry.path,
      lSpan.startLine,
      rEntry.path,
      rSpan.startLine,
    )
  ) {
    return null;
  }
  const tokenCount = measureMaximalMatch(
    lEntry.tokens,
    lSpan.tokenOffset,
    rEntry.tokens,
    rSpan.tokenOffset,
  );
  const lEnd =
    lEntry.tokens[lSpan.tokenOffset + tokenCount - 1]?.line ?? lSpan.endLine;
  const rEnd =
    rEntry.tokens[rSpan.tokenOffset + tokenCount - 1]?.line ?? rSpan.endLine;
  const lineCount = Math.min(
    lEnd - lSpan.startLine + 1,
    rEnd - rSpan.startLine + 1,
  );
  if (tokenCount < params.minTokens || lineCount < params.minLines) return null;
  return {
    id: `clone-${params.candidates.length + 1}`,
    leftFile: lEntry.path,
    leftStartLine: lSpan.startLine,
    leftEndLine: lEnd,
    rightFile: rEntry.path,
    rightStartLine: rSpan.startLine,
    rightEndLine: rEnd,
    tokenCount,
    lineCount,
    advisoryOnly: true,
    summary: `${tokenCount} normalized tokens (${lineCount} lines) match between ${lEntry.path}:${lSpan.startLine}-${lEnd} and ${rEntry.path}:${rSpan.startLine}-${rEnd}`,
  };
}

/**
 * Detect non-trivial duplicate code blocks purely without I/O.
 * Results are strictly advisory (`blocking: false`, `advisoryOnly: true`) and never block PR checks.
 */
export function detectAdvisoryClones(
  files: readonly CloneSourceFile[],
  options: CloneDetectionOptions = {},
): CloneDetectionResult {
  const minTokens = Math.max(20, Math.trunc(options.minTokens ?? 50));
  const minLines = Math.max(4, Math.trunc(options.minLines ?? 6));
  const maxClones = Math.max(1, Math.trunc(options.maxClones ?? 25));

  const eligible = files
    .filter((f) => isCloneScanEligiblePath(f.path))
    .map((f) => ({ path: f.path, tokens: tokenizeSourceForClones(f.content) }));
  const filesSkipped = files.length - eligible.length;
  const buckets = indexWindows(eligible, minTokens, minLines);

  const candidates: AdvisoryCloneCandidate[] = [];
  for (const occurrences of buckets.values()) {
    if (occurrences.length < 2) continue;
    for (let i = 0; i < occurrences.length; i += 1) {
      const first = occurrences[i];
      if (!first) continue;
      for (let j = i + 1; j < occurrences.length; j += 1) {
        const second = occurrences[j];
        if (!second) continue;
        const candidate = compareAndBuildClone({
          eligible,
          first,
          second,
          candidates,
          minTokens,
          minLines,
        });
        if (candidate !== null) candidates.push(candidate);
      }
    }
  }

  candidates.sort(
    (a, b) =>
      b.tokenCount - a.tokenCount ||
      a.leftFile.localeCompare(b.leftFile) ||
      a.leftStartLine - b.leftStartLine ||
      a.rightFile.localeCompare(b.rightFile),
  );
  const bounded = candidates.slice(0, maxClones);
  return {
    advisoryOnly: true,
    blocking: false,
    filesScanned: eligible.length,
    filesSkipped,
    clones: bounded,
    summary: `Scanned ${eligible.length} file(s) (${filesSkipped} skipped); detected ${bounded.length} advisory duplicate block(s).`,
  };
}
