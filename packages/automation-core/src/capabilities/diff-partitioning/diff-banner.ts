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
  readonly rest: string;
  readonly hasFrontmatter: boolean;
}

function isSafeCanonicalPath(src: string): boolean {
  if (!src || src.startsWith("/") || src.includes("\\")) return false;
  const segments = src.split("/");
  return segments.every((s) => s !== "" && s !== "." && s !== "..");
}

function splitPreservedPreamble(content: string): PreambleSplit {
  const shebang = SHEBANG_RE.exec(content);
  if (shebang?.[0]) {
    return {
      preamble: shebang[0],
      rest: content.slice(shebang[0].length),
      hasFrontmatter: false,
    };
  }
  const doctype = DOCTYPE_RE.exec(content);
  if (doctype?.[0]) {
    return {
      preamble: doctype[0],
      rest: content.slice(doctype[0].length),
      hasFrontmatter: false,
    };
  }
  const frontmatter = YAML_FRONTMATTER_RE.exec(content);
  if (frontmatter?.[0]) {
    return {
      preamble: frontmatter[0],
      rest: content.slice(frontmatter[0].length),
      hasFrontmatter: true,
    };
  }
  return { preamble: "", rest: content, hasFrontmatter: false };
}

function skipOptionalBlankLine(text: string): string {
  if (text.startsWith("\r\n")) return text.slice(2);
  if (text.startsWith("\n")) return text.slice(1);
  return text;
}

/**
 * Extract the declared canonical source path from a leading `GENERATED from <src> by ...`
 * copy banner, if present.
 */
export function extractGeneratedBannerSource(
  copyContent: string,
): string | null {
  if (!copyContent) return null;
  const { rest, hasFrontmatter } = splitPreservedPreamble(copyContent);
  const bannerStart = hasFrontmatter ? skipOptionalBlankLine(rest) : rest;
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

  const { preamble, rest, hasFrontmatter } =
    splitPreservedPreamble(copyContent);
  const bannerStart = hasFrontmatter ? skipOptionalBlankLine(rest) : rest;

  const cssMatch = CSS_BANNER_RE.exec(bannerStart);
  if (cssMatch?.[0]) {
    if (cssMatch.groups?.src !== expectedCanonicalPath) return false;
    return (
      preamble + bannerStart.slice(cssMatch[0].length) === canonicalContent
    );
  }

  const htmlMatch = HTML_BANNER_RE.exec(bannerStart);
  if (htmlMatch?.[0]) {
    if (htmlMatch.groups?.src !== expectedCanonicalPath) return false;
    const afterBanner = bannerStart.slice(htmlMatch[0].length);
    if (preamble + afterBanner === canonicalContent) return true;
    const afterBlank = skipOptionalBlankLine(afterBanner);
    return (
      afterBlank !== afterBanner && preamble + afterBlank === canonicalContent
    );
  }

  const lineMatch = LINE_BANNER_RE.exec(bannerStart);
  if (!lineMatch?.[0]) return false;
  if (lineMatch.groups?.src !== expectedCanonicalPath) return false;
  const prefix = lineMatch.groups?.prefix ?? "";
  if (!prefix) return false;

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
