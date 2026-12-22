import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

test("the entrypoint reports every unreadable report the same way and writes a readable one", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collect-dead-links-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const report = path.join(dir, "report.json");
  const deadLinks = path.join(dir, "out", "dead-links.json");
  const output = path.join(dir, "output");
  const run = (REPORT: string) => {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./collect.ts", import.meta.url))],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          REPORT,
          DEAD_LINKS: deadLinks,
          ARTIFACT: "links",
          GITHUB_OUTPUT: output,
        },
      },
    );
    return { status: result.status, stdout: result.stdout };
  };
  const runWith = (text: string) => {
    fs.writeFileSync(report, text);
    return run(report);
  };
  const unreadable = {
    status: 0,
    stdout: "No readable lychee report: no dead-links artifact.\n",
  };
  assert.deepEqual(
    [
      run(""),
      run(path.join(dir, "missing.json")),
      ...["", " \n", "{", "[]", "null", "1"].map(runWith),
    ],
    Array.from({ length: 8 }, () => unreadable),
  );
  assert.equal(fs.existsSync(deadLinks), false);
  assert.equal(fs.existsSync(output), false);

  assert.deepEqual(runWith("{}"), { status: 0, stdout: "" });
  assert.equal(fs.readFileSync(deadLinks, "utf8"), "[]\n");
  assert.equal(fs.readFileSync(output, "utf8"), "artifact=links\ncount=0\n");
});
