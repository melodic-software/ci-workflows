/**
 * Schema-versioned NDJSON/JSON and Markdown output helpers (zero Node builtins).
 */

/**
 * Serialize a schema-versioned record as compact JSON or single-line NDJSON.
 * @param {Record<string, unknown>} payload
 * @param {{ readonly ndjson?: boolean }} [options]
 * @returns {string}
 */
export function formatSchemaJson(payload, options = {}) {
  const stamped = { schemaVersion: 1, ...payload };
  return options.ndjson
    ? `${JSON.stringify(stamped)}\n`
    : `${JSON.stringify(stamped, null, 2)}\n`;
}

/**
 * Escape Markdown table pipe/newline characters.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeTableCell(value) {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replaceAll("\r\n", " ")
    .replaceAll("\n", " ");
}
