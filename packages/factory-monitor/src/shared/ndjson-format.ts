/**
 * Schema-versioned NDJSON/JSON and Markdown output helpers (zero Node builtins).
 */

export interface FormatSchemaJsonOptions {
  readonly ndjson?: boolean;
}

/**
 * Serialize a schema-versioned record as compact JSON or single-line NDJSON.
 */
export function formatSchemaJson(
  payload: Record<string, unknown>,
  options: FormatSchemaJsonOptions = {},
): string {
  const stamped = { schemaVersion: 1, ...payload };
  return options.ndjson
    ? `${JSON.stringify(stamped)}\n`
    : `${JSON.stringify(stamped, null, 2)}\n`;
}

/**
 * Escape Markdown table pipe/newline characters.
 */
export function escapeTableCell(value: unknown): string {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll("\r\n", " ")
    .replaceAll("\n", " ");
}
