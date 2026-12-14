import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { summarizeFindings } from "./finding-summary.ts";

/** @param {string} name */
function readSchema(name) {
  return JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
}

test("summarizeFindings ranks every schema severity and keeps critical past the count limit", () => {
  const infos = Array.from({ length: 40 }, (_, i) => ({
    severity: "info",
    path: `src/${i}.ts`,
    line: 1,
    message: "note",
  }));
  const result = summarizeFindings(
    [
      { severity: "warning", message: "w" },
      { severity: "error", message: "e" },
      { severity: "critical", message: "c" },
    ],
    [{ severity: "unlisted", message: "u" }, ...infos],
  );
  assert.equal(result.length, 25);
  assert.deepEqual(
    result.slice(0, 4).map((f) => f.severity),
    ["critical", "error", "warning", "info"],
  );
  assert.ok(result.every((f) => f.severity !== "unlisted"));
});

test("summarizeFindings keeps text at the schema maxLength and marks longer text", () => {
  const security = readSchema("./security-review.schema.json").properties
    .findings.items.properties;
  const code = readSchema("./code-review.schema.json").properties.findings.items
    .properties;
  const limit = security.message.maxLength;
  for (const field of [security.remediation, code.message, code.suggestion]) {
    assert.equal(field.maxLength, limit);
  }

  const fits = "\u{1F600}".repeat(limit);
  const [kept] = summarizeFindings([{ message: fits, remediation: fits }], []);
  assert.equal(kept?.message, fits);
  assert.equal(kept?.action, fits);

  const [cut] = summarizeFindings(
    [],
    [{ path: fits, message: `${fits}x`, suggestion: `${fits}x` }],
  );
  assert.equal(Array.from(cut?.path ?? "").length, code.path.maxLength);
  for (const text of [cut?.message ?? "", cut?.action ?? ""]) {
    assert.equal(Array.from(text).length, limit);
    assert.match(text, /\u{1F600} \(cut\)$/u);
  }
});

test("summarizeFindings stays under the environment variable limit, dropping the lowest rank first", () => {
  const wide = "\u0001".repeat(600);
  const result = summarizeFindings(
    [{ severity: "critical", message: wide, remediation: wide }],
    Array.from({ length: 40 }, () => ({
      severity: "warning",
      message: wide,
      suggestion: wide,
    })),
  );
  assert.ok(result.length > 0 && result.length < 25);
  assert.equal(result[0]?.severity, "critical");
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 100_000);
});
