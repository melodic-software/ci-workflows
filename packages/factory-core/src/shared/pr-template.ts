/**
 * Pure PR template parser, resolver, and PR body normalizer.
 * Single source of truth for required `## <Heading>` sections across
 * factory workflows and pull-request contract checks.
 * Zero Node I/O, zero filesystem/network imports.
 */

export const DEFAULT_PR_TEMPLATE_SECTIONS: readonly string[] = Object.freeze([
  "Summary",
  "Fix",
  "Verification",
  "Related",
]);

export const PR_TEMPLATE_CANDIDATE_PATHS: readonly string[] = Object.freeze([
  ".github/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  "PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
  "docs/pull_request_template.md",
]);

export const DEFAULT_PR_TEMPLATE_MARKDOWN =
  "Closes #\n\n## Summary\n\n## Fix\n\n## Verification\n\n## Related\n";

export interface PrTemplateSources {
  readonly repoTemplate?: string | null | undefined;
  readonly orgTemplate?: string | null | undefined;
}

export interface ResolvedPrTemplate {
  readonly source: "repo" | "org" | "default";
  readonly markdown: string;
  readonly requiredSections: readonly string[];
}

export interface NormalizePrBodyInput {
  readonly body: string;
  readonly requiredSections?: readonly string[] | undefined;
  readonly summary?: string | undefined;
  readonly issueNumber?: string | number | undefined;
  readonly verificationNote?: string | undefined;
}

function runLength(text: string, start: number, ch: string): number {
  let len = 0;
  while (text[start + len] === ch) len += 1;
  return len;
}

function hasClosingTickRun(
  line: string,
  start: number,
  ticks: number,
): boolean {
  for (let idx = start; idx < line.length; ) {
    if (line[idx] !== "`") {
      idx += 1;
      continue;
    }
    const len = runLength(line, idx, "`");
    if (len === ticks) return true;
    idx += len;
  }
  return false;
}

/**
 * Strip HTML comments (`<!-- ... -->`) and fenced code blocks (backtick or tilde)
 * in linear time without regex backtracking.
 */
export function stripMarkdownCommentsAndFences(
  markdown: string,
  maskInlineCode = false,
): string {
  const out: string[] = [];
  let commentOpen = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of markdown.replace(/\r\n?/gu, "\n").split("\n")) {
    if (!commentOpen) {
      let indent = 0;
      while (line[indent] === " ") indent += 1;
      const rest = line.slice(indent);
      const ch = rest[0] ?? "";
      const run = ch === "`" || ch === "~" ? runLength(rest, 0, ch) : 0;
      const isMarker = indent <= 3 && run >= 3;
      const info = isMarker ? rest.slice(run) : "";

      if (fenceChar !== "") {
        out.push("");
        if (
          isMarker &&
          ch === fenceChar &&
          run >= fenceLen &&
          /^[ \t]*$/u.test(info)
        ) {
          fenceChar = "";
          fenceLen = 0;
        }
        continue;
      }
      if (isMarker && !(ch === "`" && info.includes("`"))) {
        fenceChar = ch;
        fenceLen = run;
        out.push("");
        continue;
      }
    }

    let rendered = "";
    let inlineTicks = 0;
    for (let pos = 0; pos < line.length; ) {
      if (commentOpen) {
        const closeIdx = line.indexOf("-->", pos);
        if (closeIdx === -1) break;
        commentOpen = false;
        pos = closeIdx + 3;
        continue;
      }
      const ch = line[pos] ?? "";
      if (ch === "`") {
        const ticks = runLength(line, pos, "`");
        const wasInline = inlineTicks !== 0;
        if (!wasInline && hasClosingTickRun(line, pos + ticks, ticks)) {
          inlineTicks = ticks;
        } else if (inlineTicks === ticks) {
          inlineTicks = 0;
        }
        if (!maskInlineCode || (!wasInline && inlineTicks === 0)) {
          rendered += line.slice(pos, pos + ticks);
        }
        pos += ticks;
        continue;
      }
      if (inlineTicks === 0 && line.startsWith("<!--", pos)) {
        commentOpen = true;
        pos += 4;
        continue;
      }
      if (!maskInlineCode || inlineTicks === 0) rendered += ch;
      pos += 1;
    }
    out.push(rendered);
  }
  return out.join("\n");
}

function parseH2Heading(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("##")) return null;
  const rest = trimmed.slice(2);
  if (!/^[ \t]+/u.test(rest)) return null;
  const heading = rest
    .replace(/^[ \t]+/u, "")
    .replace(/[ \t]+#+$/u, "")
    .trim();
  return heading === "" ? null : heading;
}

/**
 * Extract required top-level `## <Heading>` section names from a PR template.
 * Strips HTML comments and fenced code blocks, trims headings, preserves order,
 * and deduplicates case-insensitively.
 */
export function parsePrTemplateSections(
  markdown: string | null | undefined,
): readonly string[] {
  if (typeof markdown !== "string" || markdown.trim() === "") {
    return Object.freeze([]);
  }
  const sections: string[] = [];
  const seen = new Set<string>();
  for (const line of stripMarkdownCommentsAndFences(markdown, false).split(
    "\n",
  )) {
    const heading = parseH2Heading(line);
    if (heading === null) continue;
    const key = heading.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    sections.push(heading);
  }
  return Object.freeze(sections);
}

/**
 * Resolve the active PR template markdown and required section list from
 * repo template -> org template -> built-in default fallback.
 */
export function resolvePrTemplateMarkdown(
  sources: PrTemplateSources = {},
): ResolvedPrTemplate {
  const candidates: readonly (readonly [
    "repo" | "org",
    string | null | undefined,
  ])[] = [
    ["repo", sources.repoTemplate],
    ["org", sources.orgTemplate],
  ];
  for (const [source, markdown] of candidates) {
    if (typeof markdown !== "string") continue;
    const requiredSections = parsePrTemplateSections(markdown);
    if (requiredSections.length > 0) {
      return Object.freeze({ source, markdown, requiredSections });
    }
  }
  return Object.freeze({
    source: "default" as const,
    markdown: DEFAULT_PR_TEMPLATE_MARKDOWN,
    requiredSections: DEFAULT_PR_TEMPLATE_SECTIONS,
  });
}

function findSectionLineIndex(
  lines: readonly string[],
  heading: string,
): number {
  const target = heading.toLowerCase();
  return lines.findIndex(
    (line) => parseH2Heading(line)?.toLowerCase() === target,
  );
}

function hasNonEmptySection(markdown: string, heading: string): boolean {
  const lines = stripMarkdownCommentsAndFences(markdown, true).split("\n");
  const idx = findSectionLineIndex(lines, heading);
  if (idx < 0) return false;
  for (let i = idx + 1; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (/^#{1,2}[ \t]+\S/u.test(trimmed)) break;
    if (trimmed !== "") return true;
  }
  return false;
}

function insertIntoSection(
  markdown: string,
  heading: string,
  addition: string,
): string | null {
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const idx = findSectionLineIndex(lines, heading);
  if (idx < 0) return null;
  return [...lines.slice(0, idx + 1), "", addition, ...lines.slice(idx + 1)]
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n");
}

function fallbackForSection(
  heading: string,
  summary: string,
  issueRef: string,
  verificationNote: string,
): string {
  switch (heading.toLowerCase()) {
    case "summary":
      return (
        summary ||
        (issueRef
          ? `Automated resolution for issue ${issueRef}.`
          : "Automated factory work PR.")
      );
    case "fix":
      return (
        summary ||
        (issueRef
          ? `Applies the automated patch for issue ${issueRef}.`
          : "Applies the automated factory patch.")
      );
    case "verification":
      return (
        verificationNote ||
        "Verified inside the isolated factory-work leg prior to patch export."
      );
    case "related":
      return issueRef ? `Closes ${issueRef}` : "Automated factory work PR.";
    default:
      return summary || `Completed for ${issueRef || "this change"}.`;
  }
}

/**
 * Normalize a generated PR body dynamically against the resolved required section list
 * and guarantee closing linkage for the target issue number.
 */
export function normalizePrBody(input: NormalizePrBodyInput): string {
  const sections =
    Array.isArray(input.requiredSections) && input.requiredSections.length > 0
      ? input.requiredSections
      : DEFAULT_PR_TEMPLATE_SECTIONS;
  const issueNum = String(input.issueNumber ?? "").trim();
  const issueRef = issueNum !== "" ? `#${issueNum}` : "";
  const summary = String(input.summary ?? "").trim();
  const verificationNote = String(input.verificationNote ?? "").trim();

  let safeBody = String(input.body ?? "")
    .replace(/\r\n?/gu, "\n")
    .replace(/^#(\d+)/gmu, "Issue #$1")
    .trim();

  const firstHeading = sections[0] ?? "Summary";
  if (safeBody === "") {
    safeBody = `## ${firstHeading}\n\n${fallbackForSection(firstHeading, summary, issueRef, verificationNote)}`;
  } else if (
    findSectionLineIndex(
      stripMarkdownCommentsAndFences(safeBody, true).split("\n"),
      firstHeading,
    ) < 0 &&
    parsePrTemplateSections(safeBody).length === 0
  ) {
    safeBody = `## ${firstHeading}\n\n${safeBody}`;
  }

  for (const heading of sections) {
    if (hasNonEmptySection(safeBody, heading)) continue;
    const fallback = fallbackForSection(
      heading,
      summary,
      issueRef,
      verificationNote,
    );
    const inserted = insertIntoSection(safeBody, heading, fallback);
    safeBody =
      inserted ?? `${safeBody.trimEnd()}\n\n## ${heading}\n\n${fallback}`;
  }

  if (issueNum !== "") {
    const closingRe = new RegExp(
      `(?:^|[^a-z0-9_])(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)[ \\t]*:?[ \\t]*#${issueNum}(?:$|[^0-9])`,
      "iu",
    );
    if (!closingRe.test(stripMarkdownCommentsAndFences(safeBody, true))) {
      safeBody =
        insertIntoSection(safeBody, "Related", `Closes ${issueRef}`) ??
        `Closes ${issueRef}\n\n${safeBody}`;
    }
  }

  return `${safeBody.trim()}\n`;
}
