import assert from "node:assert/strict";
import test from "node:test";

import * as fc from "fast-check";

import {
  deduplicateHarnessProblems,
  fingerprintHarnessProblem,
  formatHarnessProblemText,
  type HarnessProblemInput,
  harnessProblemTexts,
  isHarnessProblemInput,
  sanitizeHarnessProblems,
  sanitizeHarnessProblemV1,
  sanitizeTelemetryHarnessProblems,
} from "./index.ts";

const PRIVATE_PATH = "/home/<user>/work/private-repo/secret.ts";

for (const [name, subjects] of [
  [
    "a file",
    [
      "GUIDE.md",
      "`guide.md`",
      "docs/GUIDE.md",
      "./GUIDE.md:12",
      "docs\\GUIDE.md",
      "GUIDE.md (repository root)",
    ],
  ],
  ["a numbered file", ["part-01.diff", "context/part-12.diff"]],
  [
    "a host",
    ["registry.example.org", "registry.example.org:443", "https://registry.example.org/a"],
  ],
  ["a command", ["npm run check", "npm  run check", "`npm run check`"]],
] as const) {
  test(`every spelling of ${name} has one fingerprint`, () => {
    const prints = new Set(subjects.map(fingerprintHarnessProblem));
    assert.equal(prints.size, 1);
    assert.match([...prints][0] ?? "", /^[0-9a-f]{16}$/u);
  });
}

test("different subjects have different fingerprints, and an unusable one has none", () => {
  const subjects = ["GUIDE.md", "GUIDE.txt", "npm run check", "npm run test", "part-1.diff"];
  assert.equal(new Set(subjects.map(fingerprintHarnessProblem)).size, subjects.length);
  for (const unusable of [undefined, "", " / ", "404", "[REDACTED_HOST]"]) {
    assert.equal(fingerprintHarnessProblem(unusable), undefined, unusable);
  }
});

test("a subject keeps its name and loses private details", () => {
  const subjectOf = (subject: unknown) =>
    sanitizeHarnessProblemV1({ category: "environment", subject, summary: "missing" })?.subject;
  assert.equal(subjectOf("docs/GUIDE.md"), "GUIDE.md");
  assert.equal(subjectOf("https://registry.npmjs.org/a"), "registry.npmjs.org");
  assert.equal(subjectOf(PRIVATE_PATH), "[REDACTED_PATH]");
  assert.equal(subjectOf("/home/<user>"), "[REDACTED_PATH]");
  assert.equal(subjectOf("https://builds.example.com/x?token=1"), "[REDACTED_URL]");
  assert.equal(subjectOf("build(1).corp"), "[REDACTED_HOST]");
  assert.equal(subjectOf(7), undefined);
});

test("a report that discloses a security finding anywhere in its full text loses its subject", () => {
  const entry = { category: "other", subject: "auth.ts", summary: "cannot read the file" };
  assert.equal(sanitizeHarnessProblemV1(entry)?.subject, "auth.ts");
  for (const disclosing of [
    { ...entry, summary: `${"x ".repeat(200)}CWE-89` },
    { ...entry, tool: "exploit" },
  ]) {
    assert.equal(sanitizeHarnessProblemV1(disclosing)?.subject, undefined);
  }
});

test("harnessProblemTexts reads strings and objects and drops the rest", () => {
  const object = { category: "timeout", subject: "npm test", summary: "stopped" };
  assert.deepEqual(harnessProblemTexts(["plain", object, 7, { summary: " " }, " "]), [
    "plain",
    "[timeout] npm test: stopped",
  ]);
  assert.deepEqual(harnessProblemTexts("plain"), []);
});

test("an absolute path in tool is redacted on every output path", () => {
  const entry = { category: "tool-error", tool: PRIVATE_PATH, summary: "read failed" } as const;
  const expected = "[tool-error/[REDACTED_PATH]] read failed";
  assert.equal(formatHarnessProblemText(entry), expected);
  assert.deepEqual(sanitizeTelemetryHarnessProblems([entry]), [expected]);
  assert.equal(sanitizeHarnessProblemV1(entry)?.tool, "[REDACTED_PATH]");
  assert.deepEqual(sanitizeTelemetryHarnessProblems(sanitizeHarnessProblems([entry])), [expected]);
});

test("a path in tool that an invisible character splits is redacted", () => {
  const entry = {
    category: "tool-error",
    tool: PRIVATE_PATH.replace("home", "ho\u200Bme"),
    summary: "read failed",
  } as const;
  const expected = "[tool-error/[REDACTED_PATH]] read failed";
  assert.deepEqual(sanitizeTelemetryHarnessProblems([entry]), [expected]);
  assert.equal(sanitizeHarnessProblemV1(entry)?.tool, "[REDACTED_PATH]");
});

test("a tool path is redacted before the tool is cut to its length limit", () => {
  const tool = `${"t".repeat(70)} ${PRIVATE_PATH}`;
  const cut = sanitizeHarnessProblemV1({ category: "tool-error", tool, summary: "x" })?.tool ?? "";
  assert.ok(cut.length <= 80);
  assert.doesNotMatch(cut, /home|runner/u);
});

test("an ordinary tool name keeps the category/tool format", () => {
  const entry = { category: "tool-error", tool: "Read", summary: "missing file" } as const;
  assert.equal(formatHarnessProblemText(entry), "[tool-error/Read] missing file");
});

test("an entry with a missing or unknown category is formatted as other", () => {
  for (const [entry, expected] of [
    [{ summary: "x" }, "[other] x"],
    [{ summary: "x", tool: "Read" }, "[other/Read] x"],
    [{ summary: "x", category: "made-up", silentFailure: true }, "[other:silent] x"],
  ] as const) {
    assert.ok(isHarnessProblemInput(entry));
    assert.equal(formatHarnessProblemText(entry), expected);
    assert.equal(sanitizeHarnessProblemV1(entry)?.category, "other");
  }
});

test("deduplication compares summaries and keeps the entry with the most detail", () => {
  const entry = { category: "tool-error", tool: "Read", summary: "File  missing" } as const;
  const formatted = "[tool-error/Read] file missing";
  const redacted = "[tool-error/[REDACTED_PATH]:silent] file missing";
  assert.deepEqual(deduplicateHarnessProblems(["file missing", entry, formatted]), [entry]);
  assert.deepEqual(deduplicateHarnessProblems([entry, "file missing"]), [entry]);
  assert.deepEqual(deduplicateHarnessProblems(["a", "file missing", redacted]), ["a", redacted]);
});

test("deduplication keeps a bracket that is not a problem category", () => {
  const entries = ["[error] file missing", "file missing", "[REDACTED_PATH] file missing"];
  assert.deepEqual(deduplicateHarnessProblems(entries), entries);
});

const READ_DENIED = { category: "permission-denied", tool: "Read", summary: "permission denied" };
const BASH_DENIED = { ...READ_DENIED, tool: "Bash" };
const TOOL_ONLY = { ...READ_DENIED, summary: "a.md and b.md are denied" };
const SUBJECT_A = { category: "permission-denied", subject: "a.md", summary: TOOL_ONLY.summary };
const SUBJECT_B = { ...SUBJECT_A, subject: "b.md" };
const READ_DENIED_TEXT = "[permission-denied/Read] permission denied";

for (const [name, entries, expected] of [
  ["keeps two tools with one summary", [READ_DENIED, BASH_DENIED], [READ_DENIED, BASH_DENIED]],
  [
    "keeps two categories with one summary",
    [READ_DENIED, { ...READ_DENIED, category: "tool-error" }],
    [READ_DENIED, { ...READ_DENIED, category: "tool-error" }],
  ],
  [
    "keeps two formatted tools with one summary",
    [READ_DENIED_TEXT, "[permission-denied/Bash] permission denied"],
    [READ_DENIED_TEXT, "[permission-denied/Bash] permission denied"],
  ],
  ["prefers the object to its formatted text", [READ_DENIED_TEXT, READ_DENIED], [READ_DENIED]],
  [
    "prefers formatted text to plain text",
    ["Permission  denied", READ_DENIED_TEXT],
    [READ_DENIED_TEXT],
  ],
  [
    "drops plain text that repeats two tools",
    ["permission denied", READ_DENIED, BASH_DENIED, "permission denied"],
    [READ_DENIED, BASH_DENIED],
  ],
  [
    "keeps two subjects with one summary",
    [
      { ...READ_DENIED, subject: "a.md" },
      { ...READ_DENIED, subject: "b.md" },
    ],
    [
      { ...READ_DENIED, subject: "a.md" },
      { ...READ_DENIED, subject: "b.md" },
    ],
  ],
  ["keeps two subjects that one summary names", [SUBJECT_A, SUBJECT_B], [SUBJECT_A, SUBJECT_B]],
  [
    "keeps the entry that names the tool, whichever comes first",
    [
      { ...READ_DENIED, tool: undefined, subject: "a.md" },
      { ...READ_DENIED, subject: "a.md" },
      { ...BASH_DENIED, subject: "b.md" },
      { ...BASH_DENIED, tool: undefined, subject: "b.md" },
    ],
    [
      { ...READ_DENIED, subject: "a.md" },
      { ...BASH_DENIED, subject: "b.md" },
    ],
  ],
  [
    "keeps two tools beside an entry without one",
    [{ ...READ_DENIED, tool: undefined }, READ_DENIED, BASH_DENIED],
    [READ_DENIED, BASH_DENIED],
  ],
  [
    "keeps an entry without a tool in another category",
    [READ_DENIED, { category: "timeout", summary: "permission denied" }],
    [READ_DENIED, { category: "timeout", summary: "permission denied" }],
  ],
  [
    "matches the plain text that names a tool with the entry without one",
    [
      "[permission-denied/[REDACTED_PATH]:silent] permission denied",
      "[permission-denied] permission denied",
    ],
    ["[permission-denied/[REDACTED_PATH]:silent] permission denied"],
  ],
  [
    "gives an entry with a tool the subject of a later one",
    [TOOL_ONLY, SUBJECT_A],
    [{ ...TOOL_ONLY, subject: "a.md" }],
  ],
  [
    "gives an entry with a subject the tool of a later one",
    [SUBJECT_A, TOOL_ONLY],
    [{ ...TOOL_ONLY, subject: "a.md" }],
  ],
  [
    "keeps two subjects after an entry with only a tool",
    [TOOL_ONLY, SUBJECT_A, SUBJECT_B],
    [{ ...TOOL_ONLY, subject: "a.md" }, SUBJECT_B],
  ],
  [
    "keeps two subjects before an entry with only a tool",
    [SUBJECT_A, SUBJECT_B, TOOL_ONLY],
    [{ ...TOOL_ONLY, subject: "a.md" }, SUBJECT_B],
  ],
  [
    "adds the tool that a plain text names to the entry with the subject",
    ["[permission-denied/Read] a.md and b.md are denied", SUBJECT_A],
    [{ ...TOOL_ONLY, subject: "a.md" }],
  ],
  [
    "matches a subject with the plain text that names it",
    ["a.md is denied", { ...READ_DENIED, subject: "a.md", summary: "a.md is denied" }],
    [{ ...READ_DENIED, subject: "a.md", summary: "a.md is denied" }],
  ],
  [
    "treats an unspecified origin as plain text",
    [{ category: "other", summary: "permission denied" }, READ_DENIED],
    [READ_DENIED],
  ],
] as const) {
  test(`deduplicateHarnessProblems ${name}`, () => {
    assert.deepEqual(deduplicateHarnessProblems<string | HarnessProblemInput>(entries), expected);
  });
}

test("deduplication never loses a tool or a subject, in any order", async () => {
  const anyEntry = fc.record(
    {
      category: fc.constantFrom("permission-denied", "timeout", "other"),
      tool: fc.constantFrom("Read", "Bash"),
      subject: fc.constantFrom("a.md", "b.md"),
      summary: fc.constant(TOOL_ONLY.summary),
    },
    { requiredKeys: ["category", "summary"] },
  );
  const named = (entries: readonly HarnessProblemInput[], field: "tool" | "subject") =>
    new Set(entries.map((entry) => entry[field]).filter((name) => name !== undefined));
  await fc.assert(
    fc.property(fc.array(anyEntry, { maxLength: 8 }), (entries) => {
      const kept = deduplicateHarnessProblems<HarnessProblemInput>(entries);
      assert.deepEqual(named(kept, "tool"), named(entries, "tool"));
      assert.deepEqual(named(kept, "subject"), named(entries, "subject"));
    }),
  );
});
