import {
  escapeMarkdownTableCell,
  normalizeEmDashes,
  sanitizeInlineText,
  sanitizeLinkUrl,
  sanitizeMultilineText,
} from "./sanitizer.ts";

const SHORT_SHA_LENGTH = 7;
/** GitHub rejects a comment body over 65536 characters. */
const MAX_COMMENT_LENGTH = 60_000;
const CUT_NOTICE = "\n\n(cut)";

export type StickyOutcome =
  | "pass"
  | "clean"
  | "fail"
  | "failure"
  | "blocked"
  | "error"
  | "warn"
  | "needs-session"
  | "needs-human"
  | "action-required"
  | "skipped"
  | "info";

export interface StickyJudgeProvenance {
  readonly catalogSha: string;
  readonly resolvedModelId: string;
  readonly rubricHash: string;
}

export interface StickyCardLink {
  readonly label: string;
  readonly url: string;
}

export interface StickyPartitionRow {
  readonly partition: string;
  readonly outcome: string;
  readonly findingsCount?: number;
  readonly summary: string;
}

export interface StickyCardInput {
  readonly capability: string;
  readonly heading: string;
  readonly outcome: StickyOutcome | string;
  readonly sha?: string | undefined;
  readonly summary?: string | undefined;
  readonly meta?:
    | Readonly<Record<string, string | number | boolean>>
    | undefined;
  readonly judgeProvenance?: StickyJudgeProvenance | undefined;
  readonly partitions?: readonly StickyPartitionRow[] | undefined;
  readonly links?: readonly StickyCardLink[] | undefined;
  readonly detailsSummary?: string | undefined;
  readonly detailsBody?: string | undefined;
  readonly bulletItems?: readonly string[] | undefined;
}

export interface StickyMarkerMatch {
  readonly found: boolean;
  readonly source: "automation" | "none";
  readonly markerTag?: string;
  readonly meta: Readonly<Record<string, string>>;
}

const EXPANDED_OUTCOMES = new Set([
  "fail",
  "failure",
  "blocked",
  "error",
  "needs-session",
  "needs-human",
  "action-required",
  "changes-requested",
]);

/** Truncate a commit SHA or content hash to its short 7-character display prefix. */
export function formatShortSha(sha: string): string {
  const cleaned = sha.trim().replace(/[^a-fA-F0-9]/g, "");
  return cleaned.length <= SHORT_SHA_LENGTH
    ? cleaned
    : cleaned.slice(0, SHORT_SHA_LENGTH);
}

/** Format a heading suffix with the short SHA, or nothing when there is no SHA. */
export function formatShaSuffix(sha: string | undefined): string {
  return sha !== undefined && sha.trim().length > 0
    ? ` (\`${formatShortSha(sha)}\`)`
    : "";
}

/** Format canonical sticky comment marker line for a capability. */
export function formatStickyMarker(capability: string): string {
  return `<!-- automation-${capability} -->`;
}

/** Format versioned `:v1` sticky metadata comment line. */
export function formatStickyMarkerMeta(
  capability: string,
  meta: Readonly<Record<string, string | number | boolean>>,
): string {
  const pairs = Object.entries(meta)
    .filter(([key]) => /^[a-zA-Z0-9_-]+$/.test(key))
    .map(([key, value]) => {
      const safeValue = String(value).replaceAll(/[\s<>]/g, "_");
      return `${key}=${safeValue}`;
    });
  return `<!-- automation-${capability}:v1 ${pairs.join(" ")} -->`;
}

/** Determine whether `<details>` should open automatically (failure/blocking/human-action only). */
export function shouldExpandStickyDetails(outcome: string): boolean {
  return EXPANDED_OUTCOMES.has(outcome.trim().toLowerCase());
}

function parseMetaPairs(rawPairs: string): Readonly<Record<string, string>> {
  const parsed: Record<string, string> = {};
  for (const token of rawPairs.trim().split(/\s+/)) {
    const eqIndex = token.indexOf("=");
    if (eqIndex > 0) {
      parsed[token.slice(0, eqIndex)] = token.slice(eqIndex + 1);
    }
  }
  return parsed;
}

function noMarker(): StickyMarkerMatch {
  return { found: false, source: "none", meta: {} };
}

function buildCanonicalTag(capability?: string): string | undefined {
  if (capability === undefined || capability.length === 0) {
    return undefined;
  }
  return `automation-${capability}`;
}

function buildMetaRegex(tag: string): RegExp {
  return new RegExp(`^<!-- ${tag}:v1 ([^\\n]+) -->$`);
}

function markerMatchAt(
  lines: readonly string[],
  index: number,
  tag: string,
  metaRegex = buildMetaRegex(tag),
): StickyMarkerMatch {
  const metaMatch = metaRegex.exec(lines[index + 1]?.trim() ?? "");
  return {
    found: true,
    source: "automation",
    markerTag: tag,
    meta: metaMatch?.[1] === undefined ? {} : parseMetaPairs(metaMatch[1]),
  };
}

function scanArbitraryMarker(lines: readonly string[]): StickyMarkerMatch {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? "";
    const match = /^<!-- (automation-[a-z0-9-]+) -->$/.exec(line);
    if (match?.[1] === undefined) {
      continue;
    }
    return markerMatchAt(lines, index, match[1]);
  }
  return noMarker();
}

/** List every canonical sticky marker for a capability, in body order. */
export function listStickyMarkers(
  body: string,
  capability: string,
): readonly StickyMarkerMatch[] {
  const tag = buildCanonicalTag(capability);
  if (tag === undefined) {
    return [];
  }
  const lines = body.split(/\r?\n/);
  const markerLine = `<!-- ${tag} -->`;
  const metaRegex = buildMetaRegex(tag);
  return lines.flatMap((line, index) =>
    line.trim() === markerLine
      ? [markerMatchAt(lines, index, tag, metaRegex)]
      : [],
  );
}

/** Read canonical `<!-- automation-<capability> -->` sticky comment markers. */
export function readStickyMarker(
  body: string,
  capability?: string,
): StickyMarkerMatch {
  const lines = body.split(/\r?\n/);
  const tag = buildCanonicalTag(capability);
  if (tag === undefined) {
    return scanArbitraryMarker(lines);
  }
  const markerLine = `<!-- ${tag} -->`;
  const index = lines.findIndex((line) => line.trim() === markerLine);
  return index < 0 ? noMarker() : markerMatchAt(lines, index, tag);
}

/** Extract parsed `:v1` metadata pairs from a sticky comment body. */
export function parseStickyCardMeta(
  body: string,
  capability?: string,
): Readonly<Record<string, string>> {
  return readStickyMarker(body, capability).meta;
}

export function renderLinksLine(
  links: readonly StickyCardLink[],
): string | undefined {
  const rendered: string[] = [];
  for (const link of links) {
    const safeUrl = sanitizeLinkUrl(link.url);
    if (safeUrl !== undefined) {
      rendered.push(`[${sanitizeInlineText(link.label)}](${safeUrl})`);
    }
  }
  return rendered.length > 0 ? rendered.join(" | ") : undefined;
}

/** Render a partition findings count, or a dash when it is missing or not a number. */
function formatFindingsCell(count: unknown): string {
  return Number.isFinite(count) ? String(count) : "-";
}

export function renderPartitionTable(
  rows: readonly StickyPartitionRow[],
  formatOutcome: (outcome: string) => string,
): readonly string[] {
  const lines = [
    "| Partition | Outcome | Findings | Summary |",
    "| --- | --- | ---: | --- |",
  ];
  for (const row of rows) {
    lines.push(
      `| ${escapeMarkdownTableCell(row.partition)} | ${formatOutcome(row.outcome)} | ${formatFindingsCell(row.findingsCount)} | ${escapeMarkdownTableCell(row.summary)} |`,
    );
  }
  return lines;
}

const HEX_SHA_RE = /^[0-9a-f]{7,64}$/iu;
const MAX_JUDGE_MODEL_LEN = 120;

/**
 * Validate and sanitize an untrusted `judgeProvenance` object, returning
 * `undefined` if required hashes or model identifiers are missing/invalid.
 */
export function sanitizeJudgeProvenance(
  raw: unknown,
): StickyJudgeProvenance | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const catalogRaw =
    typeof obj.catalogSha === "string" ? obj.catalogSha.trim() : "";
  const rubricRaw =
    typeof obj.rubricHash === "string" ? obj.rubricHash.trim() : "";
  const modelRaw =
    typeof obj.resolvedModelId === "string" ? obj.resolvedModelId : "";
  if (!HEX_SHA_RE.test(catalogRaw) || !HEX_SHA_RE.test(rubricRaw)) {
    return undefined;
  }
  const resolvedModelId = sanitizeInlineText(modelRaw)
    .slice(0, MAX_JUDGE_MODEL_LEN)
    .trim();
  if (resolvedModelId === "") {
    return undefined;
  }
  return {
    catalogSha: catalogRaw.toLowerCase(),
    resolvedModelId,
    rubricHash: rubricRaw.toLowerCase(),
  };
}

export function renderProvenanceLine(
  provenance: StickyJudgeProvenance,
): string {
  const model = sanitizeInlineText(provenance.resolvedModelId);
  const catalog = formatShortSha(provenance.catalogSha);
  const rubric = formatShortSha(provenance.rubricHash);
  return `Judge: \`${model}\` (catalog \`${catalog}\`, rubric \`${rubric}\`)`;
}

function renderDetailsBlock(input: StickyCardInput): readonly string[] {
  const bodyParts: string[] = [];
  if (input.bulletItems !== undefined && input.bulletItems.length > 0) {
    bodyParts.push(
      ...input.bulletItems.map((item) => `- ${sanitizeInlineText(item)}`),
    );
  }
  if (input.detailsBody !== undefined && input.detailsBody.trim().length > 0) {
    bodyParts.push(sanitizeMultilineText(input.detailsBody));
  }
  if (bodyParts.length === 0) {
    return [];
  }
  const openTag = shouldExpandStickyDetails(input.outcome)
    ? "<details open>"
    : "<details>";
  const summaryLabel = sanitizeInlineText(input.detailsSummary ?? "Details");
  return [
    openTag,
    `<summary>${summaryLabel}</summary>`,
    "",
    ...bodyParts,
    "",
    "</details>",
  ];
}

function boundCommentBody(body: string): string {
  if (body.length <= MAX_COMMENT_LENGTH) return body;
  const kept = body
    .slice(0, MAX_COMMENT_LENGTH - CUT_NOTICE.length)
    .replace(/\p{Surrogate}$/u, "");
  return `${kept}${CUT_NOTICE}`;
}

/**
 * Render a unified sticky PR or issue status card using canonical
 * `<!-- automation-<capability> -->` markers, 7-char SHAs, `partition` labels,
 * optional judge provenance, clickable links, and failure-only `<details open>`.
 */
export function renderStickyCard(input: StickyCardInput): string {
  const lines: string[] = [formatStickyMarker(input.capability)];
  if (input.meta !== undefined && Object.keys(input.meta).length > 0) {
    lines.push(formatStickyMarkerMeta(input.capability, input.meta));
  }
  lines.push(
    `### ${sanitizeInlineText(input.heading)}${formatShaSuffix(input.sha)}`,
  );
  if (input.summary !== undefined && input.summary.trim().length > 0) {
    lines.push("", sanitizeMultilineText(input.summary));
  }
  if (input.judgeProvenance !== undefined) {
    lines.push("", renderProvenanceLine(input.judgeProvenance));
  }
  const linksLine =
    input.links !== undefined ? renderLinksLine(input.links) : undefined;
  if (linksLine !== undefined) {
    lines.push("", linksLine);
  }
  if (input.partitions !== undefined && input.partitions.length > 0) {
    lines.push(
      "",
      ...renderPartitionTable(input.partitions, escapeMarkdownTableCell),
    );
  }
  const detailsLines = renderDetailsBlock(input);
  if (detailsLines.length > 0) {
    lines.push("", ...detailsLines);
  }
  return boundCommentBody(normalizeEmDashes(lines.join("\n")));
}

/** Convenience sticky card renderer for pull-request review verdict comments. */
export function renderPrVerdictComment(
  input: Omit<StickyCardInput, "capability">,
): string {
  return renderStickyCard({ ...input, capability: "review-pull-request" });
}

const UNBLOCK_CAPABILITY = "unblock-pull-request";

/** Whether a comment carries the marker `renderUnblockStickyComment` writes. */
export function isUnblockStickyComment(body: string): boolean {
  return listStickyMarkers(body, UNBLOCK_CAPABILITY).length > 0;
}

/** The marker that records which head an unblock round worked on. */
export function formatUnblockRoundMarker(sha: string, attempt: number): string {
  return `${formatStickyMarker(UNBLOCK_CAPABILITY)}\n${formatStickyMarkerMeta(UNBLOCK_CAPABILITY, { sha, attempt })}`;
}

/** Convenience sticky card renderer for pull-request unblock status comments. */
export function renderUnblockStickyComment(
  input: Omit<StickyCardInput, "capability">,
): string {
  return renderStickyCard({ ...input, capability: UNBLOCK_CAPABILITY });
}
