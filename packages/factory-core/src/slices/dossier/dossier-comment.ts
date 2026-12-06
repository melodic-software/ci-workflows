/**
 * Pure sticky dossier comment sanitizer and Markdown renderer.
 * Zero Node builtins, zero I/O, zero slice imports.
 */

export const DOSSIER_SUMMARY_MARKER = "<!-- factory-dossier-summary -->";
export const MAX_DOSSIER_EXCERPT_CHARS = 1200;

const BIDI_CONTROL_REGEX = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu;

export interface DossierPreviewFile {
  readonly fileName: string;
  readonly content: string;
}

export interface RenderDossierCommentInput {
  readonly branch: string;
  readonly owner: string;
  readonly repo: string;
  readonly events?: readonly string[];
  readonly commandLabel?: string;
  readonly pivot?: boolean;
  readonly files?: readonly DossierPreviewFile[];
}

export interface RenderedDossierComment {
  readonly marker: string;
  readonly body: string;
  readonly publishedCount: number;
  readonly events: readonly string[];
}

function escapeHtmlAngles(value: string): string {
  return value.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Sanitize an untrusted single-line value for Markdown table/heading cells:
 * strips bidi controls, flattens newlines, normalizes em-dashes, escapes
 * HTML angles and pipes, and neutralizes `@mentions`.
 */
export function sanitizeDossierInline(value: unknown): string {
  return escapeHtmlAngles(
    String(value ?? "")
      .replaceAll(BIDI_CONTROL_REGEX, "")
      .replaceAll(/[\r\n]+/gu, " ")
      .replaceAll(/\s*\u2014\s*/gu, " - ")
      .replaceAll("|", "\\|")
      .replaceAll(/@(?!\u200b)/gu, "@\u200b")
      .trim(),
  );
}

/**
 * Sanitize and bound a multi-line Markdown excerpt for the `<details>` preview.
 */
export function sanitizeDossierExcerpt(
  value: unknown,
  maxChars: number = MAX_DOSSIER_EXCERPT_CHARS,
): string {
  const cleaned = escapeHtmlAngles(
    String(value ?? "")
      .replaceAll(BIDI_CONTROL_REGEX, "")
      .replaceAll("\r\n", "\n")
      .replaceAll(/\s*\u2014\s*/gu, " - ")
      .replaceAll(/@(?!\u200b)/gu, "@\u200b")
      .trim(),
  );
  if (cleaned.length <= maxChars) return cleaned;
  const budget = Math.max(0, maxChars - 3);
  return `${cleaned
    .slice(0, budget)
    .replace(/(?:&(?:l|lt|g|gt)?|@)$/u, "")
    .trimEnd()}...`;
}

/**
 * Render the sticky dossier summary issue comment with sanitized excerpts and links.
 */
export function renderDossierComment(
  input: RenderDossierCommentInput,
): RenderedDossierComment {
  const rawBranch = String(input.branch ?? "").trim();
  const safeBranch = sanitizeDossierInline(rawBranch);
  const encodedBranch = rawBranch.split("/").map(encodeURIComponent).join("/");
  const owner = encodeURIComponent(String(input.owner ?? "").trim());
  const repo = encodeURIComponent(String(input.repo ?? "").trim());
  const pivot = Boolean(input.pivot);

  const events = (input.events ?? [])
    .map((e) => String(e ?? "").trim())
    .filter(Boolean);
  if (
    input.commandLabel === "needs-prototype" &&
    events.length > 0 &&
    !events.includes("prototyped")
  ) {
    events.push("prototyped");
  }

  const published = (input.files ?? [])
    .filter(
      (f) => typeof f?.fileName === "string" && f.fileName.trim().length > 0,
    )
    .map((f) => {
      const cleanName = f.fileName.trim().replace(/^\/+/u, "");
      const relPath = cleanName.startsWith("dossier/")
        ? cleanName
        : `dossier/${cleanName}`;
      const encodedRel = relPath.split("/").map(encodeURIComponent).join("/");
      const url = `https://github.com/${owner}/${repo}/blob/${encodedBranch}/${encodedRel}`;
      return {
        relPath,
        link: `[${relPath}](${url})`,
        excerpt: sanitizeDossierExcerpt(f.content),
      };
    });

  const linksCell =
    published.length > 0 ? published.map((f) => f.link).join(", ") : "none";
  const eventsCell =
    events.length > 0
      ? events.map((e) => `\`${sanitizeDossierInline(e)}\``).join(", ")
      : "none";

  const lines = [
    DOSSIER_SUMMARY_MARKER,
    `### Factory Dossier: ${safeBranch}`,
    "",
    "| Published files | Events | `existing_fix_detected` |",
    "| --- | --- | --- |",
    `| ${linksCell} | ${eventsCell} | \`${String(pivot)}\` |`,
  ];

  if (published.length > 0) {
    lines.push("", "<details>", "<summary>Dossier preview</summary>", "");
    for (const item of published) {
      lines.push(`#### \`${item.relPath}\``, "", item.excerpt, "");
    }
    lines.push("</details>");
  }

  return Object.freeze({
    marker: DOSSIER_SUMMARY_MARKER,
    body: `${lines.join("\n")}\n`,
    publishedCount: published.length,
    events: Object.freeze([...events]),
  });
}
