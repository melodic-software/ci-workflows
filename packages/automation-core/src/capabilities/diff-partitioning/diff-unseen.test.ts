import assert from "node:assert/strict";
import test from "node:test";

import { promptOverridePath, SECTIONED_PROMPT_STAGES } from "#shared/configuration/index.ts";

import { type DiffFileInput, partitionPrDiff } from "./index.ts";

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const EDIT = "@@ -1 +1 @@\n-a\n+b\n";

const change = (filename: string, overrides: Partial<DiffFileInput> = {}): DiffFileInput => ({
  filename,
  status: "M",
  oldMode: "100644",
  newMode: "100644",
  oldBlob: OLD,
  newBlob: NEW,
  additions: 1,
  deletions: 1,
  ...overrides,
});

const patchOf = (filename: string, hunk: string): string =>
  `diff --git a/${filename} b/${filename}\n--- a/${filename}\n+++ b/${filename}\n${hunk}`;

function unseenIn(
  files: readonly DiffFileInput[],
  hunks: Readonly<Record<string, string>> = {},
): readonly (readonly string[])[] {
  const patchesByPath = Object.fromEntries(
    files.map(({ filename }) => [filename, patchOf(filename, hunks[filename] ?? EDIT)]),
  );
  return partitionPrDiff({ files, patchesByPath }).unseenFiles.map((file) => [
    file.filename,
    file.reason,
  ]);
}

const RENAMED = { status: "R100", oldFilename: "old", newBlob: OLD, additions: 0, deletions: 0 };

for (const [label, file] of [
  ["an edit", change("src/a.ts")],
  ["a mode change with a diff", change("run.sh", { newMode: "100755", newBlob: OLD })],
  ["a pure rename", change("src/a.ts", RENAMED)],
  ["a pure rename of a binary file", change("a.png", { ...RENAMED, isBinary: true })],
  ["an identical copy", change("src/a.ts", { ...RENAMED, status: "C100" })],
  ["a changed copy", change("src/a.ts", { status: "C090", oldFilename: "old" })],
  ["code in a vendor folder", change("plugins/p/vendor/lib/a.js")],
  ["the lock file of a package that runs with sudo", change("vendor/playwright/package-lock.json")],
  ["a rename that only adds lines", change("a.ts", { status: "R090", deletions: 0 })],
] as const) {
  test(`${label} has no unseen content`, () => {
    assert.deepEqual(unseenIn([file]), []);
  });
}

for (const [label, file, reason] of [
  ["a binary file", change("a.dat", { isBinary: true }), /binary/u],
  ["a deleted binary file", change("a.dat", { status: "D", isBinary: true }), /binary/u],
  ["an image", change("a.png", { isBinary: true }), /binary/u],
  ["text with the name of an image", change("a.png"), /generated and media/u],
  ["a lock file", change("package-lock.json"), /generated and media/u],
  ["a built file", change("dist/a.js"), /generated and media/u],
  [
    "code in a vendor folder that the repository marks",
    change("vendor/lib/a.js", { isMarkedVendored: true }),
    /^\.gitattributes on the base branch marks it linguist-vendored or linguist-generated$/u,
  ],
  [
    "a path that the repository skips",
    change("captures/talk/transcript.md", { isSkippedPath: true }),
    /^stages\.diff-partitioning\.skipPaths on the base branch leaves it out$/u,
  ],
  ["a submodule", change("lib", { isSubmodule: true }), /submodule/u],
  [
    "a rename that also changes the mode",
    change("a.ts", { ...RENAMED, newMode: "100755" }),
    /more than the name/u,
  ],
  [
    "a rename without proof that the content is the same",
    change("a.ts", { ...RENAMED, newBlob: NEW }),
    /more than the name/u,
  ],
  [
    "a copy without proof that the content is the same",
    change("a.ts", { ...RENAMED, status: "C100", newBlob: NEW }),
    /not identical/u,
  ],
  ["a file that became a link", change("a.ts", { status: "T", deletions: 2 }), /removed lines/u],
  [
    "a pure rename to a name that stands for more than one file",
    change("x\uFFFD.ts", RENAMED),
    /its name is not valid UTF-8/u,
  ],
] as const) {
  test(`${label} has unseen content`, () => {
    const [unseen, ...others] = unseenIn([file, change("src/other.ts")]);
    assert.equal(unseen?.[0], file.filename);
    assert.match(unseen?.[1] ?? "", reason);
    assert.deepEqual(others, []);
  });
}

for (const [label, hunk, unseen] of [
  ["shows every changed line", "@@ -1,2 +1 @@\n-a\n-b\n+c\n", []],
  ["misses a removed line", "@@ -1 +1 @@\n-a\n+c\n", ["its removed lines are not in the diff"]],
  ["misses an added line", "@@ -1,2 +0,0 @@\n-a\n-b\n", ["its added lines are not in the diff"]],
] as const) {
  test(`a rename whose diff ${label} has ${unseen.length} reasons to be unseen`, () => {
    const file = change("a.ts", { status: "R090", oldFilename: "b.ts", deletions: 2 });
    const patch = `diff --git a/b.ts b/a.ts\nrename from b.ts\nrename to a.ts\n${hunk}`;
    const { unseenFiles } = partitionPrDiff({ files: [file], patchesByPath: { "a.ts": patch } });
    assert.deepEqual(
      unseenFiles.map(({ reason }) => reason),
      unseen,
    );
  });
}

test("the vendored mark leaves out nothing outside a vendor folder", () => {
  assert.deepEqual(unseenIn([change("src/a.ts", { isMarkedVendored: true })]), []);
});

test("only a plain file that skipPaths names is marked as skipped", () => {
  const skipped = (name: string, overrides: Partial<DiffFileInput> = {}): DiffFileInput =>
    change(name, { isSkippedPath: true, ...overrides });
  const files = [
    skipped("captures/talk.md"),
    skipped("captures/slide.png", { isBinary: true }),
    skipped("captures/gone.md", { status: "D", newMode: "000000" }),
    skipped("captures/new.md", { status: "A", oldMode: "000000" }),
    skipped("captures/link.md", { newMode: "120000" }),
    skipped("captures/run.sh", { newMode: "100755" }),
    skipped("captures/lib", { newMode: "160000", isSubmodule: true }),
    skipped("captures/old-lib", {
      status: "D",
      oldMode: "160000",
      newMode: "000000",
      isSubmodule: true,
    }),
    skipped("captures/was-link.md", { oldMode: "120000" }),
    skipped("captures/token.png", { isBinary: true }),
    skipped("captures/x\uFFFD.md"),
    skipped("captures/rules.md", { status: "R090", oldFilename: "captures/AGENTS.md" }),
    change("slide.png", { isBinary: true }),
    change("copy.md", {
      ...RENAMED,
      status: "C100",
      oldFilename: "captures/talk.md",
      newMode: "100755",
    }),
  ];
  const unseen = partitionPrDiff({ files }).unseenFiles;
  assert.deepEqual(
    unseen.map(({ filename }) => filename),
    files.map(({ filename }) => filename),
  );
  assert.deepEqual(
    unseen.filter((file) => file.skipped).map(({ filename }) => filename),
    ["captures/talk.md", "captures/slide.png", "captures/gone.md", "captures/new.md"],
  );
});

for (const [label, overrides] of [
  ["a pure rename", RENAMED],
  ["an identical copy", { ...RENAMED, status: "C100" }],
  ["a rename that only adds lines", { ...RENAMED, status: "R090", newBlob: NEW, additions: 1 }],
] as const) {
  test(`${label} out of a skipped path holds the merge, and one inside it does not`, () => {
    const moved = { ...overrides, oldFilename: "captures/x.md", comesFromSkippedPath: true };
    const agentFile = change("captures/.claude/skills/x/a.md", { ...moved, isSkippedPath: true });
    const files = [
      change("src/x.ts", moved),
      change(".claude/skills/x/SKILL.md", moved),
      agentFile,
      change("captures/y.md", { ...moved, isSkippedPath: true }),
    ];
    const held = partitionPrDiff({ files }).unseenFiles.filter((file) => !file.skipped);
    assert.deepEqual(
      held,
      [{}, { control: true }, { control: true }].map((marker, index) => ({
        filename: files[index]?.filename,
        oldFilename: "captures/x.md",
        reason: "it comes from a path that no reviewer was shown",
        ...marker,
      })),
    );
  });
}

test("a skipped path leaves out no file that can change what agents or workflows do", () => {
  for (const name of [
    ".github/workflows/a.yml",
    "captures/AGENTS.md",
    "captures/GEMINI.md",
    "captures/claude.local.md",
    "captures/package.json",
    "captures/x/.claude/settings.json",
    "captures/x/.cursor/rules/a.mdc",
    "captures/x/.mcp.json",
    "captures/x/.Claude/settings.json",
    "captures/x/.MCP.json",
  ]) {
    assert.deepEqual(unseenIn([change(name, { isSkippedPath: true })]), [], name);
  }
});

const REVIEW_POLICY = [...SECTIONED_PROMPT_STAGES.map(promptOverridePath), "docs/review/policy.md"];

for (const [label, overrides] of [
  ["under a skipped path", { isSkippedPath: true }],
  ["that a pure rename brings in", RENAMED],
  ["that is an identical copy", { ...RENAMED, status: "C100" }],
] as const) {
  test(`the reviews are shown a review policy file ${label}`, () => {
    const files = REVIEW_POLICY.map((name) => change(name, overrides));
    const patchesByPath = Object.fromEntries(
      REVIEW_POLICY.map((name) => [name, patchOf(name, `@@ -0,0 +1 @@\n+${name}\n`)]),
    );
    const { partitions, unseenFiles } = partitionPrDiff({ files, patchesByPath });
    assert.deepEqual(partitions[0]?.requiredFilesReviewed, REVIEW_POLICY);
    for (const name of REVIEW_POLICY) assert.ok(partitions[0]?.diffText.includes(`+${name}\n`));
    assert.deepEqual(unseenFiles, []);
  });
}

test("a review policy file that a pure rename brings in is unseen when its text is missing", () => {
  const files = [change("docs/review/code-review.md", RENAMED)];
  assert.deepEqual(partitionPrDiff({ files }).unseenFiles, [
    {
      filename: "docs/review/code-review.md",
      oldFilename: "old",
      reason: "it has no diff",
      control: true,
    },
  ]);
});

test("a submodule or agent file that no reviewer was shown is marked as control", () => {
  const marks = (filename: string, overrides: object) =>
    partitionPrDiff({ files: [change(filename, overrides)] }).unseenFiles.map(
      ({ control }) => control,
    );
  assert.deepEqual(marks("lib/engine", { isSubmodule: true }), [true]);
  assert.deepEqual(marks("src/AGENTS.md", { isBinary: true }), [true]);
  assert.deepEqual(marks("assets/logo.png", { isBinary: true }), [undefined]);
});

for (const status of ["R100", "C100"]) {
  test(`a ${status} onto a control path is unseen when its text is missing or binary`, () => {
    const unseenAfterMove = (oldFilename: string, filename: string, overrides: object = {}) =>
      partitionPrDiff({
        files: [change(filename, { ...RENAMED, status, oldFilename, ...overrides })],
      }).unseenFiles.map(({ reason }) => reason);
    const missing = ["it has no diff"];
    for (const [from, to] of [
      ["docs/x.yml", ".github/workflows/x.yml"],
      [".github/actions/a/fixtures/x.yml", ".github/workflows/x.yml"],
      ["docs/x.md", ".claude/skills/x/SKILL.md"],
      ["docs/x.md", "src/AGENTS.md"],
    ] as const) {
      assert.deepEqual(unseenAfterMove(from, to), missing, to);
      assert.deepEqual(unseenAfterMove(from, to, { isBinary: true }), ["git treats it as binary"]);
    }
    const toOwners = ["docs/owners.txt", ".github/CODEOWNERS"] as const;
    assert.deepEqual(unseenAfterMove(...toOwners, { isProtectedPath: true }), missing);
    assert.deepEqual(unseenAfterMove("docs/x.yml", "src/x.ts"), []);
    assert.deepEqual(unseenAfterMove("a.png", "b.png", { isBinary: true }), []);
  });
}

test("a file without a diff or with bytes that are not UTF-8 has unseen content", () => {
  const files = [change("a.ts"), change("b.ts")];
  const { unseenFiles } = partitionPrDiff({
    files,
    patchesByPath: { "a.ts": patchOf("a.ts", "@@ -1 +1 @@\n-a\n+a\uFFFD\n") },
  });
  assert.deepEqual(unseenFiles, [
    { filename: "a.ts", reason: "it is not valid UTF-8 or contains U+FFFD" },
    { filename: "b.ts", reason: "it has no diff" },
  ]);
});

test("a copy that also changes the mode is unseen when the file that it copies is shown", () => {
  const copy = { ...RENAMED, status: "C100", oldFilename: "tool.sh", newMode: "100755" };
  assert.deepEqual(unseenIn([change("tool.sh"), change("bin/tool.sh", copy)]), [
    ["bin/tool.sh", "a copy that is not identical is left out"],
  ]);
});

const longLine = `@@ -1 +1 @@\n-a\n+${"x".repeat(160 * 1024)}\n`;

test("a line or a patch without a hunk that is cut has unseen content, a long file has not", () => {
  const files = [change("cut.ts"), change("header.ts"), change("long.ts")];
  const lines = "+some line\n".repeat(30_000);
  assert.deepEqual(
    unseenIn(files, {
      "cut.ts": longLine,
      "header.ts": "x".repeat(160 * 1024),
      "long.ts": `@@ -1 +1,30000 @@\n${lines}`,
    }).map(([filename]) => filename),
    ["cut.ts", "header.ts"],
  );
});

test("a deduplicated plugin copy is unseen only when the change that it copies is", () => {
  const files = [change("lib/a.mjs"), change("plugins/p/lib/a.mjs")];
  assert.deepEqual(unseenIn(files), []);
  assert.deepEqual(
    unseenIn(files, { "lib/a.mjs": longLine, "plugins/p/lib/a.mjs": longLine }).map(
      ([filename]) => filename,
    ),
    ["lib/a.mjs", "plugins/p/lib/a.mjs"],
  );
});

test("Tier 3 lists every file that only the summary names, with or without a sample", () => {
  const files = Array.from({ length: 320 }, (_, i) =>
    change(i < 5 ? `.github/workflows/w${i}.yml` : `docs/doc${i}.md`, {
      newBlob: String(i).padStart(40, "0"),
    }),
  );
  const hunks = Object.fromEntries(files.map((f, i) => [f.filename, `@@ -1 +1 @@\n-a\n+b-${i}\n`]));
  const unseen = unseenIn(files, hunks);
  assert.equal(unseen.length, 315);
  assert.ok(
    unseen.every(([name, reason]) => /^docs/u.test(name ?? "") && /too large/u.test(reason ?? "")),
  );
});
