import { trimChar } from "./string-scan.ts";

const STOP_WORDS = new Set([
  "with",
  "from",
  "that",
  "this",
  "when",
  "into",
  "only",
  "until",
  "should",
  "must",
  "more",
  "less",
  "than",
  "also",
  "have",
  "does",
  "not",
  "none",
  "both",
  "each",
  "same",
  "such",
  "over",
  "under",
]);

const MIN_KEYWORD_LENGTH = 4;
const MIN_KEYWORD_MATCHES = 2;

export interface ScopeRule {
  readonly id: string;
  readonly heading: string;
  readonly rationale: string;
  readonly keywords: readonly string[];
  readonly pathGlobs: readonly string[];
}

export interface ScopeKnowledgeBase {
  readonly title: string;
  readonly rules: readonly ScopeRule[];
}

export interface ScopeCandidate {
  readonly title: string;
  readonly summary?: string;
  readonly paths?: readonly string[];
}

export interface ScopeMatch {
  readonly matched: boolean;
  readonly confidence: "path" | "keyword" | "none";
  readonly ruleId?: string;
  readonly heading?: string;
  readonly rationale?: string;
}

function slugifyHeading(text: string, fallbackIndex: number): string {
  const slug = trimChar(text.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-"), "-");
  return slug.length > 0 ? slug : `rule-${fallbackIndex}`;
}

function normalizeTokenList(raw: string): readonly string[] {
  const tokens = raw
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .map((part) => part.trim())
    .filter(
      (part) => part.length >= MIN_KEYWORD_LENGTH && !STOP_WORDS.has(part),
    );
  return [...new Set(tokens)];
}

function extractBacktickedPaths(lines: readonly string[]): readonly string[] {
  const found: string[] = [];
  for (const line of lines) {
    const matches = line.matchAll(/`([^`]+)`/g);
    for (const match of matches) {
      const value = match[1]?.trim() ?? "";
      if (value.includes("/") || value.includes("*")) {
        found.push(value);
      }
    }
  }
  return [...new Set(found)];
}

function stripOptionalBullet(line: string): string {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("-") || trimmed.startsWith("*")) {
    return trimmed.slice(1).trimStart();
  }
  return trimmed;
}

function isKeywordsLine(line: string): boolean {
  return stripOptionalBullet(line).toLowerCase().startsWith("keywords:");
}

function extractKeywordsLinePayload(line: string): string | null {
  const rest = stripOptionalBullet(line);
  if (!rest.toLowerCase().startsWith("keywords:")) {
    return null;
  }
  const payload = rest.slice("keywords:".length).trim();
  return payload.length > 0 ? payload : null;
}

function extractHeading(
  line: string,
  minHashes: number,
  maxHashes: number,
): string | null {
  let hashes = 0;
  while (hashes < line.length && line[hashes] === "#") {
    hashes += 1;
  }
  if (hashes < minHashes || hashes > maxHashes) {
    return null;
  }
  const sep = line[hashes];
  if (sep !== " " && sep !== "\t") {
    return null;
  }
  const heading = line.slice(hashes + 1).trim();
  return heading.length > 0 ? heading : null;
}

function extractExplicitKeywords(lines: readonly string[]): readonly string[] {
  const keywords: string[] = [];
  for (const line of lines) {
    const payload = extractKeywordsLinePayload(line);
    if (payload !== null) {
      keywords.push(...normalizeTokenList(payload));
    }
  }
  return [...new Set(keywords)];
}

function buildRuleFromSection(
  heading: string,
  bodyLines: readonly string[],
  index: number,
): ScopeRule {
  const trimmedLines = bodyLines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const explicitKeywords = extractExplicitKeywords(trimmedLines);
  const pathGlobs = extractBacktickedPaths(trimmedLines);
  const bodyTokens = normalizeTokenList([heading, ...trimmedLines].join(" "));
  const keywords = [...new Set([...explicitKeywords, ...bodyTokens])];
  const rationaleLine = trimmedLines.find((line) => !isKeywordsLine(line));
  return {
    id: slugifyHeading(heading, index),
    heading,
    rationale: rationaleLine ?? heading,
    keywords,
    pathGlobs,
  };
}

/** Parse markdown sections describing deferred or out-of-scope automation areas. */
export function parseScopeKnowledgeBase(markdown: string): ScopeKnowledgeBase {
  const lines = markdown.split(/\r?\n/);
  let title = "Scope Knowledge Base";
  let currentHeading: string | undefined;
  let currentBody: string[] = [];
  const rules: ScopeRule[] = [];

  for (const line of lines) {
    const h1 = extractHeading(line, 1, 1);
    if (h1 !== null && rules.length === 0 && currentHeading === undefined) {
      title = h1;
      continue;
    }
    const section = extractHeading(line, 2, 3);
    if (section !== null) {
      if (currentHeading !== undefined) {
        rules.push(
          buildRuleFromSection(currentHeading, currentBody, rules.length + 1),
        );
      }
      currentHeading = section;
      currentBody = [];
      continue;
    }
    if (currentHeading !== undefined) {
      currentBody.push(line);
    }
  }
  if (currentHeading !== undefined) {
    rules.push(
      buildRuleFromSection(currentHeading, currentBody, rules.length + 1),
    );
  }
  return { title, rules };
}

export function globMatchesPath(pattern: string, targetPath: string): boolean {
  const normalizedPattern = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  const normalizedPath = targetPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (normalizedPattern === normalizedPath) {
    return true;
  }
  const escaped = normalizedPattern
    .replaceAll(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("**/", "__GLOBSTAR_SLASH__")
    .replaceAll("**", "__GLOBSTAR__")
    .replaceAll("*", "[^/]*")
    .replaceAll("?", "[^/]")
    .replaceAll("__GLOBSTAR_SLASH__", "(?:.*/)?")
    .replaceAll("__GLOBSTAR__", ".*");
  return new RegExp(`^${escaped}$`).test(normalizedPath);
}

function matchPathsAgainstRule(
  paths: readonly string[],
  rule: ScopeRule,
): boolean {
  for (const targetPath of paths) {
    if (rule.pathGlobs.some((glob) => globMatchesPath(glob, targetPath))) {
      return true;
    }
  }
  return false;
}

function countKeywordOverlap(
  candidateTokens: ReadonlySet<string>,
  ruleKeywords: readonly string[],
): number {
  let count = 0;
  for (const keyword of ruleKeywords) {
    if (candidateTokens.has(keyword)) {
      count += 1;
    }
  }
  return count;
}

function toCandidate(input: ScopeCandidate | string): ScopeCandidate {
  if (typeof input === "string") {
    return { title: input };
  }
  return input;
}

/** Check whether a proposed finding or task matches an intentionally deferred scope rule. */
export function matchOutOfScopeProposal(
  candidateInput: ScopeCandidate | string,
  knowledgeBase: ScopeKnowledgeBase,
): ScopeMatch {
  const candidate = toCandidate(candidateInput);
  const paths = candidate.paths ?? [];

  for (const rule of knowledgeBase.rules) {
    if (
      paths.length > 0 &&
      rule.pathGlobs.length > 0 &&
      matchPathsAgainstRule(paths, rule)
    ) {
      return {
        matched: true,
        confidence: "path",
        ruleId: rule.id,
        heading: rule.heading,
        rationale: rule.rationale,
      };
    }
  }

  const text = `${candidate.title} ${candidate.summary ?? ""}`;
  const candidateTokens = new Set(normalizeTokenList(text));
  let bestRule: ScopeRule | undefined;
  let bestCount = 0;
  for (const rule of knowledgeBase.rules) {
    const overlap = countKeywordOverlap(candidateTokens, rule.keywords);
    if (overlap > bestCount) {
      bestCount = overlap;
      bestRule = rule;
    }
  }

  if (bestRule !== undefined && bestCount >= MIN_KEYWORD_MATCHES) {
    return {
      matched: true,
      confidence: "keyword",
      ruleId: bestRule.id,
      heading: bestRule.heading,
      rationale: bestRule.rationale,
    };
  }

  return { matched: false, confidence: "none" };
}
