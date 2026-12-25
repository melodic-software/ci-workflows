function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const inner = trimmed.slice(1, -1);
  return inner.replaceAll(/\\([\\"])/gu, "$1");
}

function normalizeDiffPath(rawPath: string): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === "/dev/null" || unquoted === "") return "";
  return unquoted.replace(/^[ab]\//u, "").replace(/^\.\//u, "");
}

export function extractTouchedPathsFromPatch(patchText: string): readonly string[] {
  if (!patchText) return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  const record = (raw: string) => {
    const normalized = normalizeDiffPath(raw);
    if (normalized !== "" && !seen.has(normalized)) {
      seen.add(normalized);
      paths.push(normalized);
    }
  };
  for (const line of patchText.split(/\r?\n/u)) {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      record(line.slice(4));
      continue;
    }
    const header = /^diff --git ("(?:\\.|[^"])+"|\S+) ("(?:\\.|[^"])+"|\S+)$/u.exec(line);
    if (header) {
      record(header[1] ?? "");
      record(header[2] ?? "");
    }
  }
  return paths;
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
  const touched = extractTouchedPathsFromPatch(patchText);
  if (touched.length === 0) return [];
  const matchers = excludePaths.filter((p) => p.trim() !== "").map(globToRegExp);
  return touched.filter((filePath) => matchers.some((re) => re.test(filePath)));
}
