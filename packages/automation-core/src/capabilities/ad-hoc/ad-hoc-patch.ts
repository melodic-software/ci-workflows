const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

const ESCAPE_MAP: Readonly<Record<string, number>> = Object.freeze({
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  "\\": 0x5c,
  '"': 0x22,
});

function decodeOctalEscape(
  inner: string,
  idx: number,
): { readonly byte: number; readonly next: number } | null {
  const slice = inner.slice(idx, idx + 3);
  if (!/^[0-7]{3}$/u.test(slice)) return null;
  return { byte: Number.parseInt(slice, 8), next: idx + 3 };
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i] ?? "";
    if (ch !== "\\") {
      bytes.push(...new TextEncoder().encode(ch));
      i += 1;
      continue;
    }
    const oct = decodeOctalEscape(inner, i + 1);
    if (oct) {
      bytes.push(oct.byte);
      i = oct.next;
      continue;
    }
    const nextCh = inner[i + 1] ?? "";
    const mapped = ESCAPE_MAP[nextCh];
    bytes.push(...(mapped === undefined ? new TextEncoder().encode(nextCh) : [mapped]));
    i += nextCh ? 2 : 1;
  }
  return utf8Decoder.decode(new Uint8Array(bytes));
}

function normalizeDiffPath(rawPath: string, stripDiffPrefix: boolean): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === "/dev/null" || unquoted === "") return "";
  const stripped = stripDiffPrefix ? unquoted.replace(/^[ab]\//u, "") : unquoted;
  return stripped.replace(/^\.\//u, "");
}

function parseUnquotedDiffHeader(rest: string): readonly string[] {
  if (!rest.startsWith("a/")) return [];
  const candidates: string[] = [];
  let splitIdx = rest.indexOf(" b/");
  while (splitIdx !== -1) {
    const left = rest.slice(2, splitIdx);
    const right = rest.slice(splitIdx + 3);
    if (left === right && left !== "") return [normalizeDiffPath(left, false)];
    if (left !== "" && right !== "") {
      candidates.push(normalizeDiffPath(left, false), normalizeDiffPath(right, false));
    }
    splitIdx = rest.indexOf(" b/", splitIdx + 1);
  }
  return candidates;
}

const QUOTED_HEADER_PATTERNS = [
  /^("(?:\\.|[^"])+") ("(?:\\.|[^"])+")$/u,
  /^("(?:\\.|[^"])+") (b\/.+)$/u,
  /^(a\/.+) ("(?:\\.|[^"])+")$/u,
] as const;

function parseDiffGitHeader(line: string): readonly string[] {
  const rest = line.slice("diff --git ".length);
  for (const pattern of QUOTED_HEADER_PATTERNS) {
    const match = pattern.exec(rest);
    if (match) {
      return [
        normalizeDiffPath(match[1] ?? "", true),
        normalizeDiffPath(match[2] ?? "", true),
      ].filter(Boolean);
    }
  }
  return parseUnquotedDiffHeader(rest);
}

function extractMetadataPath(line: string): readonly string[] {
  if (line.startsWith("+++ ") || line.startsWith("--- ")) {
    const p = normalizeDiffPath(line.slice(4), true);
    return p ? [p] : [];
  }
  for (const prefix of ["rename from ", "rename to ", "copy from ", "copy to "]) {
    if (line.startsWith(prefix)) {
      const p = normalizeDiffPath(line.slice(prefix.length), false);
      return p ? [p] : [];
    }
  }
  const binaryMatch = /^Binary files (.+) and (.+) differ$/u.exec(line);
  if (binaryMatch) {
    return [
      normalizeDiffPath(binaryMatch[1] ?? "", true),
      normalizeDiffPath(binaryMatch[2] ?? "", true),
    ].filter(Boolean);
  }
  return [];
}

export interface ParsedPatchPaths {
  readonly paths: readonly string[];
  readonly unparsedBlocks: number;
}

function splitDiffBlocks(patchText: string): readonly (readonly string[])[] {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const line of patchText.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      current = [line];
      blocks.push(current);
      continue;
    }
    if (current) current.push(line);
  }
  return blocks;
}

function extractBlockPaths(lines: readonly string[]): readonly string[] {
  const header = lines[0] ?? "";
  const collected = [...parseDiffGitHeader(header)];
  for (const line of lines.slice(1)) {
    if (line.startsWith("@@ ") || line === "GIT binary patch") break;
    collected.push(...extractMetadataPath(line));
  }
  return collected;
}

export function inspectPatchPaths(patchText: string): ParsedPatchPaths {
  if (!patchText) return { paths: [], unparsedBlocks: 0 };
  const seen = new Set<string>();
  const paths: string[] = [];
  let unparsedBlocks = 0;

  for (const block of splitDiffBlocks(patchText)) {
    const blockPaths = extractBlockPaths(block);
    if (blockPaths.length === 0) {
      unparsedBlocks += 1;
      continue;
    }
    for (const p of blockPaths) {
      if (!seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    }
  }
  return { paths, unparsedBlocks };
}

export function extractTouchedPathsFromPatch(patchText: string): readonly string[] {
  return inspectPatchPaths(patchText).paths;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/^\.\//u, "").replace(/\/+$/u, "");
  let out = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i] ?? "";
    if (ch === "*" && normalized[i + 1] === "*") {
      if (normalized[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 3;
      } else {
        out += ".*";
        i += 2;
      }
      continue;
    }
    if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[\\^$.|+()[\]{}]/u.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  out += "(?:/.*)?$";
  return new RegExp(out, "u");
}

export function findExcludedPatchPaths(
  patchText: string,
  excludePaths: readonly string[],
): readonly string[] {
  if (!patchText || excludePaths.length === 0) return [];
  const { paths } = inspectPatchPaths(patchText);
  if (paths.length === 0) return [];
  const matchers = excludePaths.filter((p) => p.trim() !== "").map(globToRegExp);
  return paths.filter((filePath) => matchers.some((re) => re.test(filePath)));
}
