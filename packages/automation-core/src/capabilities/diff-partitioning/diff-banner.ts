/**
 * Pure full-file generated-banner verification for synced plugin copies.
 * Zero Node builtins, zero I/O.
 */

const PLUGIN_COPY_PATH_RE = /^plugins\/[^/]+\/.+/u;
const SHEBANG_RE = /^#![^\r\n]*\r?\n/u;
const DOCTYPE_RE = /^<!doctype\b[^\r\n]*\r?\n/iu;
const YAML_FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n/u;
const LINE_BANNER_RE =
  /^(?<prefix>\/\/|#)[ \t]+GENERATED from (?<src>\S+) by [^\r\n]*(?:\r?\n|$)/u;
const CSS_BANNER_RE =
  /^\/\*[ \t]*GENERATED from (?<src>\S+) by [\s\S]*?\*\/\r?\n/u;
const HTML_BANNER_RE =
  /^<!--[ \t]*GENERATED from (?<src>\S+) by [\s\S]*?-->\r?\n/u;
const MAX_LINE_BANNER_LINES = 4;

interface PreambleSplit {
  readonly preamble: string;
  readonly bannerStart: string;
}

function isSafeCanonicalPath(src: string): boolean {
  if (!src || src.startsWith("/") || src.includes("\\")) return false;
  const segments = src.split("/");
  return segments.every((s) => s !== "" && s !== "." && s !== "..");
}

function skipOptionalBlankLine(text: string): string {
  if (text.startsWith("\r\n")) return text.slice(2);
  if (text.startsWith("\n")) return text.slice(1);
  return text;
}

function splitPreservedPreamble(content: string): PreambleSplit {
  const opening = (SHEBANG_RE.exec(content) ?? DOCTYPE_RE.exec(content))?.[0];
  if (opening !== undefined) {
    return { preamble: opening, bannerStart: content.slice(opening.length) };
  }
  const frontmatter = YAML_FRONTMATTER_RE.exec(content)?.[0];
  return frontmatter === undefined
    ? { preamble: "", bannerStart: content }
    : {
        preamble: frontmatter,
        bannerStart: skipOptionalBlankLine(content.slice(frontmatter.length)),
      };
}

/**
 * Extract the declared canonical source path from a leading `GENERATED from <src> by ...`
 * copy banner, if present.
 */
export function extractGeneratedBannerSource(
  copyContent: string,
): string | null {
  if (!copyContent) return null;
  const { bannerStart } = splitPreservedPreamble(copyContent);
  const match =
    LINE_BANNER_RE.exec(bannerStart) ??
    CSS_BANNER_RE.exec(bannerStart) ??
    HTML_BANNER_RE.exec(bannerStart);
  const src = match?.groups?.src ?? "";
  return isSafeCanonicalPath(src) ? src : null;
}

/**
 * Verify that `copyContent` differs from `canonicalContent` ONLY by a leading
 * `GENERATED from <expectedCanonicalPath> by ...` banner and is otherwise 100%
 * byte-identical across the entire file.
 */
export function verifyBannerOnlyCopyContent(
  copyContent: string,
  canonicalContent: string,
  expectedCanonicalPath: string,
): boolean {
  if (!copyContent || !expectedCanonicalPath) return false;
  if (!isSafeCanonicalPath(expectedCanonicalPath)) return false;

  const { preamble, bannerStart } = splitPreservedPreamble(copyContent);

  const cssMatch = CSS_BANNER_RE.exec(bannerStart);
  if (cssMatch) {
    if (cssMatch.groups?.src !== expectedCanonicalPath) return false;
    return (
      preamble + bannerStart.slice(cssMatch[0].length) === canonicalContent
    );
  }

  const htmlMatch = HTML_BANNER_RE.exec(bannerStart);
  if (htmlMatch) {
    if (htmlMatch.groups?.src !== expectedCanonicalPath) return false;
    const afterBanner = bannerStart.slice(htmlMatch[0].length);
    if (preamble + afterBanner === canonicalContent) return true;
    const afterBlank = skipOptionalBlankLine(afterBanner);
    return (
      afterBlank !== afterBanner && preamble + afterBlank === canonicalContent
    );
  }

  const lineMatch = LINE_BANNER_RE.exec(bannerStart);
  if (lineMatch?.groups?.src !== expectedCanonicalPath) return false;
  const prefix = lineMatch.groups.prefix ?? "";

  let offset = lineMatch[0].length;
  for (let lineCount = 1; lineCount <= MAX_LINE_BANNER_LINES; lineCount += 1) {
    if (preamble + bannerStart.slice(offset) === canonicalContent) {
      return true;
    }
    if (lineCount === MAX_LINE_BANNER_LINES) break;
    const nextSlice = bannerStart.slice(offset);
    if (!nextSlice.startsWith(prefix)) break;
    const nlIdx = nextSlice.indexOf("\n");
    offset += nlIdx >= 0 ? nlIdx + 1 : nextSlice.length;
  }
  return false;
}

export interface VerifyBannerOnlyCopyPairParams {
  readonly canonicalPath: string;
  readonly copyPath: string;
  readonly canonicalOldText: string;
  readonly canonicalNewText: string;
  readonly copyOldText: string;
  readonly copyNewText: string;
  readonly isAdded?: boolean | undefined;
  readonly isDeleted?: boolean | undefined;
}

/**
 * Verify that both pre- and post-change full file contents of `copyPath` match
 * `canonicalPath` byte-for-byte once the generated copy banner is removed.
 */
export function verifyBannerOnlyCopyPair(
  params: VerifyBannerOnlyCopyPairParams,
): boolean {
  if (
    !params.canonicalPath ||
    params.canonicalPath.startsWith("plugins/") ||
    !PLUGIN_COPY_PATH_RE.test(params.copyPath)
  ) {
    return false;
  }
  if (
    !params.isAdded &&
    !verifyBannerOnlyCopyContent(
      params.copyOldText,
      params.canonicalOldText,
      params.canonicalPath,
    )
  ) {
    return false;
  }
  if (
    !params.isDeleted &&
    !verifyBannerOnlyCopyContent(
      params.copyNewText,
      params.canonicalNewText,
      params.canonicalPath,
    )
  ) {
    return false;
  }
  return true;
}
