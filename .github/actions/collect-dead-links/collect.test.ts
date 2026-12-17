import assert from "node:assert/strict";
import test from "node:test";

import { extractDeadLinksFromReport } from "./collect.ts";

test("extractDeadLinksFromReport groups by sorted URL, flattens detail newlines, and deduplicates locations", () => {
  const result = extractDeadLinksFromReport({
    error_map: {
      "docs/b.md": [
        {
          url: "https://example.invalid/z",
          status: { code: 404, details: "not\nfound" },
          span: { line: 4, column: 1 },
        },
      ],
      "docs/a.md": [
        {
          url: "https://example.invalid/z",
          status: { code: 404, text: "404" },
          span: { line: 2, column: 3 },
        },
        {
          url: "https://example.invalid/z",
          status: { code: 404, text: "404" },
          span: { line: 2, column: 3 },
        },
        {
          url: "https://example.invalid/a",
          status: { text: "Network error" },
          span: { line: 1, column: null },
        },
      ],
    },
  });

  assert.deepEqual(result, [
    {
      url: "https://example.invalid/a",
      status: null,
      detail: "Network error",
      locations: [{ path: "docs/a.md", line: 1, column: null }],
    },
    {
      url: "https://example.invalid/z",
      status: 404,
      detail: "not found",
      locations: [
        { path: "docs/a.md", line: 2, column: 3 },
        { path: "docs/b.md", line: 4, column: 1 },
      ],
    },
  ]);
});
