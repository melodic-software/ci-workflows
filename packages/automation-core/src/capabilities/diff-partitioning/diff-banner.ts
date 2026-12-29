const PLUGIN_COPY_PATH_RE = /^plugins\/[^/]+\/.+/u;
const SHEBANG_RE = /^#![^\r\n]*\r?\n/u;
const DOCTYPE_RE = /^<!doctype\b[^\r\n]*\r?\n/iu;
const YAML_FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n/u;
const LINE_BANNER_RE = /^(?<prefix>\/\/|#)[ \t]+GENERATED from (?<src>\S+) by [^\r\n]*(?:\r?\n|$)/u;
const CSS_BANNER_RE = /^\/\*[ \t]*GENERATED from (?<src>\S+) by [\s\S]*?\*\/\r?\n/u;
const HTML_BANNER_RE = /^<!--[ \t]*GENERATED from (?<src>\S+) by [\s\S]*?-->\r?\n/u;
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

export function extractGeneratedBannerSource(copyContent: string): string | null {
  if (!copyContent) return null;
  const { bannerStart } = splitPreservedPreamble(copyContent);
  const match =
    LINE_BANNER_RE.exec(bannerStart) ??
    CSS_BANNER_RE.exec(bannerStart) ??
    HTML_BANNER_RE.exec(bannerStart);
  const src = match?.groups?.src ?? "";
  return isSafeCanonicalPath(src) ? src : null;
}

function matchesAfterBlockBanner(split: PreambleSplit, banner: string, canonical: string): boolean {
  return split.preamble + split.bannerStart.slice(banner.length) === canonical;
}

function matchesAfterHtmlBanner(split: PreambleSplit, banner: string, canonical: string): boolean {
  if (matchesAfterBlockBanner(split, banner, canonical)) return true;
  const afterBanner = split.bannerStart.slice(banner.length);
  const afterBlank = skipOptionalBlankLine(afterBanner);
  return afterBlank !== afterBanner && split.preamble + afterBlank === canonical;
}

function matchesAfterLineBanner(
  { preamble, bannerStart }: PreambleSplit,
  match: RegExpExecArray,
  canonical: string,
): boolean {
  const prefix = match.groups?.prefix ?? "";
  let offset = match[0].length;
  for (let lineCount = 1; lineCount <= MAX_LINE_BANNER_LINES; lineCount += 1) {
    const rest = bannerStart.slice(offset);
    if (preamble + rest === canonical) return true;
    if (!rest.startsWith(prefix)) return false;
    const nlIdx = rest.indexOf("\n");
    offset += nlIdx >= 0 ? nlIdx + 1 : rest.length;
  }
  return false;
}

export function verifyBannerOnlyCopyContent(
  copyContent: string,
  canonicalContent: string,
  expectedCanonicalPath: string,
): boolean {
  if (!copyContent || !isSafeCanonicalPath(expectedCanonicalPath)) return false;

  const split = splitPreservedPreamble(copyContent);
  const cssMatch = CSS_BANNER_RE.exec(split.bannerStart);
  const htmlMatch = HTML_BANNER_RE.exec(split.bannerStart);
  const lineMatch = LINE_BANNER_RE.exec(split.bannerStart);
  const match = cssMatch ?? htmlMatch ?? lineMatch;
  if (match?.groups?.src !== expectedCanonicalPath) return false;

  if (match === cssMatch) return matchesAfterBlockBanner(split, match[0], canonicalContent);
  if (match === htmlMatch) return matchesAfterHtmlBanner(split, match[0], canonicalContent);
  return matchesAfterLineBanner(split, match, canonicalContent);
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

export function verifyBannerOnlyCopyPair(params: VerifyBannerOnlyCopyPairParams): boolean {
  if (
    !params.canonicalPath ||
    params.canonicalPath.startsWith("plugins/") ||
    !PLUGIN_COPY_PATH_RE.test(params.copyPath)
  ) {
    return false;
  }
  if (
    !params.isAdded &&
    !verifyBannerOnlyCopyContent(params.copyOldText, params.canonicalOldText, params.canonicalPath)
  ) {
    return false;
  }
  if (
    !params.isDeleted &&
    !verifyBannerOnlyCopyContent(params.copyNewText, params.canonicalNewText, params.canonicalPath)
  ) {
    return false;
  }
  return true;
}
