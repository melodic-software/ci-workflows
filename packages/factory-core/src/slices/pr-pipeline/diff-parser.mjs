/**
 * Pure git-diff parser (`--raw -z`, `--numstat -z`, unified diff splitter) and UTF-8 byte helpers.
 * Zero Node builtins, zero I/O.
 */

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8");

/**
 * @typedef {{
 *   readonly oldMode: string;
 *   readonly newMode: string;
 *   readonly oldBlob: string;
 *   readonly newBlob: string;
 *   readonly status: string;
 *   readonly score: number | null;
 *   readonly path: string;
 *   readonly oldPath: string | null;
 * }} GitRawEntry
 */

/**
 * @typedef {{
 *   readonly path: string;
 *   readonly oldPath: string | null;
 *   readonly additions: number;
 *   readonly deletions: number;
 *   readonly isBinary: boolean;
 * }} GitNumstatEntry
 */

/**
 * Compute exact UTF-8 byte length without Node `Buffer`.
 * @param {string} text
 * @returns {number}
 */
export function utf8ByteLength(text) {
  return TEXT_ENCODER.encode(text).byteLength;
}

/**
 * Truncate a single UTF-8 string to fit within `maxBytes` without splitting surrogate pairs.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
export function truncateUtf8ToBytes(text, maxBytes) {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Parse NUL-delimited `git diff --raw --no-abbrev -z` output.
 * @param {string} rawText
 * @returns {GitRawEntry[]}
 */
export function parseGitDiffRaw(rawText) {
  if (!rawText) return [];
  const tokens = rawText.split("\0");
  /** @type {GitRawEntry[]} */
  const entries = [];
  let index = 0;
  while (index < tokens.length) {
    const header = tokens[index] ?? "";
    index += 1;
    if (header === "") continue;
    const clean = header.startsWith(":") ? header.slice(1) : header;
    const parts = clean.trim().split(/\s+/u);
    if (parts.length < 5) continue;
    const [oldMode, newMode, oldBlob, newBlob, rawStatus] = parts;
    const statusToken = rawStatus ?? "";
    const statusLetter = statusToken.charAt(0);
    const scoreStr = statusToken.slice(1);
    const score =
      scoreStr !== "" && /^\d+$/u.test(scoreStr)
        ? Number.parseInt(scoreStr, 10)
        : null;

    if (statusLetter === "R" || statusLetter === "C") {
      const oldPath = tokens[index] ?? "";
      const newPath = tokens[index + 1] ?? "";
      index += 2;
      if (newPath !== "") {
        entries.push({
          oldMode: oldMode ?? "",
          newMode: newMode ?? "",
          oldBlob: oldBlob ?? "",
          newBlob: newBlob ?? "",
          status: statusToken,
          score,
          path: newPath,
          oldPath: oldPath || null,
        });
      }
    } else {
      const filePath = tokens[index] ?? "";
      index += 1;
      if (filePath !== "") {
        entries.push({
          oldMode: oldMode ?? "",
          newMode: newMode ?? "",
          oldBlob: oldBlob ?? "",
          newBlob: newBlob ?? "",
          status: statusToken,
          score,
          path: filePath,
          oldPath: null,
        });
      }
    }
  }
  return entries;
}

/**
 * Parse NUL-delimited `git diff --numstat -z` output.
 * @param {string} numstatText
 * @returns {GitNumstatEntry[]}
 */
export function parseGitDiffNumstat(numstatText) {
  if (!numstatText) return [];
  const tokens = numstatText.split("\0");
  /** @type {GitNumstatEntry[]} */
  const entries = [];
  let index = 0;
  while (index < tokens.length) {
    const record = tokens[index] ?? "";
    index += 1;
    if (record === "") continue;
    const firstTab = record.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;

    const addStr = record.slice(0, firstTab);
    const delStr = record.slice(firstTab + 1, secondTab);
    const restPath = record.slice(secondTab + 1);
    const isBinary = addStr === "-" || delStr === "-";
    const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;

    if (restPath === "") {
      const oldPath = tokens[index] ?? "";
      const newPath = tokens[index + 1] ?? "";
      index += 2;
      if (newPath !== "") {
        entries.push({
          path: newPath,
          oldPath: oldPath || null,
          additions,
          deletions,
          isBinary,
        });
      }
    } else {
      entries.push({
        path: restPath,
        oldPath: null,
        additions,
        deletions,
        isBinary,
      });
    }
  }
  return entries;
}

/** @param {string} raw @returns {string} */
function unquoteGitPath(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"')) {
    return raw.replace(/\t+$/u, "");
  }
  const inner = raw.slice(1, -1);
  /** @type {number[]} */
  const bytes = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (ch === "\\" && i + 1 < inner.length) {
      const rest = inner.slice(i + 1);
      const oct = /^([0-7]{3})/u.exec(rest);
      if (oct) {
        bytes.push(Number.parseInt(oct[1] ?? "0", 8));
        i += 3;
        continue;
      }
      const next = inner[i + 1] ?? "";
      i += 1;
      const escapeMap = /** @type {Record<string, number>} */ ({
        a: 7,
        b: 8,
        t: 9,
        n: 10,
        v: 11,
        f: 12,
        r: 13,
      });
      if (Object.hasOwn(escapeMap, next)) {
        bytes.push(escapeMap[next] ?? 0);
      } else {
        bytes.push(...TEXT_ENCODER.encode(next));
      }
      continue;
    }
    bytes.push(...TEXT_ENCODER.encode(ch));
  }
  return TEXT_DECODER.decode(Uint8Array.from(bytes));
}

/**
 * @param {string} headerLine
 * @param {readonly string[]} blockLines
 * @returns {string}
 */
function extractTargetPathFromDiffBlock(headerLine, blockLines) {
  for (let i = 1; i < Math.min(blockLines.length, 10); i += 1) {
    const line = (blockLines[i] ?? "").replace(/\t+$/u, "");
    if (line.startsWith("+++ b/")) return unquoteGitPath(line.slice(6));
    if (line.startsWith('+++ "b/')) return unquoteGitPath(`"${line.slice(7)}`);
    if (line.startsWith("rename to ")) return unquoteGitPath(line.slice(10));
    if (line.startsWith("copy to ")) return unquoteGitPath(line.slice(8));
    if (
      line.startsWith("--- a/") &&
      (blockLines[i + 1] ?? "").replace(/\t+$/u, "") === "+++ /dev/null"
    ) {
      return unquoteGitPath(line.slice(6));
    }
    if (
      line.startsWith('--- "a/') &&
      (blockLines[i + 1] ?? "").replace(/\t+$/u, "") === "+++ /dev/null"
    ) {
      return unquoteGitPath(`"${line.slice(7)}`);
    }
    if (line.startsWith("@@ ")) break;
  }
  const match =
    /^diff --git (?:"a\/((?:[^"\\]|\\.)+)"|a\/(\S+)) (?:"b\/((?:[^"\\]|\\.)+)"|b\/(\S+))$/u.exec(
      headerLine,
    );
  if (match) {
    if (match[3] !== undefined) return unquoteGitPath(`"${match[3]}"`);
    if (match[4] !== undefined) return unquoteGitPath(match[4]);
    if (match[1] !== undefined) return unquoteGitPath(`"${match[1]}"`);
    if (match[2] !== undefined) return unquoteGitPath(match[2]);
  }
  return "";
}

/**
 * Split a unified `git diff` string into per-file patch text keyed by path.
 * @param {string} diffText
 * @returns {Map<string, string>}
 */
export function splitUnifiedDiffByFile(diffText) {
  /** @type {Map<string, string>} */
  const byFile = new Map();
  if (!diffText) return byFile;
  const lines = diffText.split("\n");
  /** @type {string[]} */
  let current = [];

  const flush = () => {
    if (current.length === 0) return;
    const targetPath = extractTargetPathFromDiffBlock(
      current[0] ?? "",
      current,
    );
    if (targetPath !== "") {
      const body = current.join("\n");
      byFile.set(targetPath, body.endsWith("\n") ? body : `${body}\n`);
    }
    current = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) flush();
    if (current.length > 0 || line.startsWith("diff --git "))
      current.push(line);
  }
  flush();
  return byFile;
}
