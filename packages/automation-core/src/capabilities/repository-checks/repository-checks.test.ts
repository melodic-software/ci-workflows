import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AUTOMATION_CONFIG } from "#shared/configuration/index.ts";
import {
  CODEPOINT_RULES,
  DEFAULT_PARALLEL_CHECK_IDS,
  DEFAULT_RATCHETS,
  evaluateActionShaPins,
  evaluateBidiUnicode,
  evaluateCantFailTests,
  evaluateChecksOutcome,
  evaluateContextBudgets,
  evaluateDeepParentTraversals,
  evaluateDiffMutationReport,
  evaluateEnvScripts,
  evaluateFunctionParams,
  evaluateIfFormatPacking,
  evaluateInlineRunLines,
  evaluateInlineScriptLines,
  evaluateJobTimeouts,
  evaluateLegacyGithubJs,
  evaluatePolicyRatchets,
  evaluateStaticAnalysisRatchet,
  evaluateWorkflowAndActionInputs,
  evaluateWorkflowComments,
  evaluateWorkflowIfComplexity,
  evaluateWorkflowLineCount,
  parseAstGrepJsonFindings,
  parseGolangciJsonFindings,
  parseHadolintJsonFindings,
  parseTombiGithubFindings,
  parseTyConciseFindings,
  parseYamllintParsableFindings,
  resolvePolicyRatchetSettings,
  scanBytesForBidiUnicode,
  scanRepositoryEntriesForBidiUnicode,
} from "./index.ts";

test("bidi-unicode covers all 10 standards codepoint rules, UTF-16, invalid UTF-8, and binary exclusions", () => {
  assert.equal(CODEPOINT_RULES.length, 10);
  const sampleCodePoints = [
    0x0000, 0x061c, 0x200b, 0x202e, 0x2060, 0x2066, 0xfe0f, 0xfeff, 0xe0001,
    0xe0100,
  ];
  const content = sampleCodePoints
    .map((cp) => String.fromCodePoint(cp))
    .join("\n");
  const findings = evaluateBidiUnicode([{ path: "src/sample.ts", content }]);
  assert.equal(findings.length, 10);
  assert.deepEqual(
    findings.map((f) => f.category),
    CODEPOINT_RULES.map((r) => r.category),
  );

  const binarySkipped = scanRepositoryEntriesForBidiUnicode(
    [
      {
        path: "assets/logo.png",
        bytes: new Uint8Array([0x00, 0xff, 0xfe, 0x00]),
      },
      { path: "vendor/custom.binblob", bytes: new Uint8Array([0x00, 0xff]) },
      { path: "notes/raw.data", bytes: new Uint8Array([0xff, 0xfe]) },
    ],
    "error",
    new Set(["vendor/custom.binblob"]),
  );
  assert.equal(binarySkipped.skippedBinaryCount, 2);
  assert.equal(binarySkipped.scannedCount, 1);

  const invalidUtf8 = scanBytesForBidiUnicode(
    new Uint8Array([0x80, 0x81]),
    "unclassified/blob.xyz",
  );
  assert.equal(invalidUtf8.skipped, false);
  assert.equal(invalidUtf8.findings[0]?.category, "unclassified-non-utf8");

  const excludedScan = scanRepositoryEntriesForBidiUnicode(
    [
      { path: "sources/video/info.json", content: "hi\u200B\uFE0F" },
      { path: "courses/mod/a.json", content: "ok\u200C" },
      { path: "scripts/check.ts", content: "const x = '\u200B';\n" },
    ],
    "error",
    undefined,
    ["courses/**", "sources/**"],
  );
  assert.equal(excludedScan.scannedCount, 1);
  assert.equal(excludedScan.skippedBinaryCount, 0);
  assert.deepEqual(
    excludedScan.findings.map((f) => f.file),
    ["scripts/check.ts"],
  );
});

test("cant-fail-scanner detects weak tests across all 6 languages and runner configs", () => {
  const files = [
    {
      path: "src/a.test.ts",
      content: [
        'test("zero", () => { const a = 1; });',
        'test("inert", () => { expect(true).toBe(true); expect(x).toBe(x); });',
        'test("recomputed", () => { expect(sum(1, 2)).toBe(sum(1, 2)); });',
        'test("conditional", () => { if (ok) { expect(1).toBe(2); } });',
        'test("mockOnly", () => { expect(fn).toHaveBeenCalledWith(1); });',
        'it.only("focused", () => { expect(1).toBe(1); });',
        "function assertValid(v: number) { expect(v).toBeGreaterThan(0); }",
        'test("usesHelper", () => { assertValid(5); });',
        'test("mockCallbackEarlyReturn", async () => {\n  const fetchPage = async (n: number) => {\n    if (n === 0) {\n      return 1;\n    }\n    return 2;\n  };\n  expect(await fetchPage(0)).toBe(1);\n});',
        'test("outerEarlyReturn", () => {\n  if (!ready) {\n    return;\n  }\n  expect(ready).toBe(true);\n});',
      ].join("\n"),
    },
    {
      path: "tests/test_sample.py",
      content: [
        "def test_empty():",
        "    x = 1",
        "",
        "def test_ok_after_if():",
        "    if True:",
        "        x = 2",
        "    assert x == 2",
      ].join("\n"),
    },
    {
      path: "tests/SampleTests.cs",
      content: "[Fact]\npublic void EmptyTest() { var x = 1; }",
    },
    {
      path: "pkg/sample_test.go",
      content: "func TestEmpty(t *testing.T) { _ = 1 }",
    },
    {
      path: "tests/sample_test.sh",
      content: "test_empty() {\n  echo hi\n}",
    },
    {
      path: "tests/Sample.Tests.ps1",
      content: 'It "does nothing" {\n  $a = 1\n}',
    },
    {
      path: "playwright.config.ts",
      content: "export default { retries: 2 };",
    },
  ];
  const findings = evaluateCantFailTests(files, "error");
  const kinds = new Set(findings.map((f) => f.kind));
  const languages = new Set(findings.map((f) => f.language));
  assert.ok(kinds.has("zero-assertion"));
  assert.ok(kinds.has("inert-assertion"));
  assert.ok(kinds.has("recomputed-expectation"));
  assert.ok(kinds.has("conditional-assertion"));
  assert.ok(kinds.has("mock-only-oracle"));
  assert.ok(kinds.has("flaky-passes-suite"));
  assert.ok(kinds.has("only-not-forbidden"));
  assert.deepEqual(
    ["bash", "config", "csharp", "go", "js-ts", "python", "powershell"].every(
      (lang) => languages.has(lang as never),
    ),
    true,
  );
  assert.equal(
    findings.some((f) => f.name === "usesHelper"),
    false,
  );
  assert.equal(
    findings.some((f) => f.name === "test_ok_after_if"),
    false,
  );
  assert.equal(
    findings.some((f) => f.name === "mockCallbackEarlyReturn"),
    false,
  );
  assert.equal(
    findings.some(
      (f) =>
        f.name === "outerEarlyReturn" && f.kind === "conditional-assertion",
    ),
    true,
  );
});

test("evaluateCantFailTests scans JS/TS test bodies past destructured params and options objects", () => {
  const content = [
    'import { expect, test as it } from "@playwright/test";',
    "function verifyDestructured({ value }: { value: number }) {",
    "  expect(value).toBe(1);",
    "}",
    'it("destructured fixture asserts", async ({ page: browserPage }) => {',
    '  await browserPage.goto("/login");',
    '  await expect(browserPage).toHaveScreenshot("login.png");',
    "});",
    'it("options object and destructured fixture", { tag: "@smoke" }, async ({ page }) => {',
    '  await expect(page).toHaveTitle("Home");',
    "});",
    'it("function expression with destructured fixture", async function ({ page }) {',
    "  verifyDestructured({ value: 1 });",
    "});",
    'it("empty destructured fixture still fails", async ({ page }) => {',
    '  await page.goto("/empty");',
    "});",
  ].join("\n");
  const findings = evaluateCantFailTests(
    [{ path: "tests/e2e/specs/identity-pages.spec.ts", content }],
    "error",
  );
  assert.deepEqual(
    findings.map(({ name, kind }) => [name, kind]),
    [["empty destructured fixture still fails", "zero-assertion"]],
  );
});

test("evaluateCantFailTests treats PowerShell backticks as continuations and escapes while preserving JS template literals", () => {
  const psContent = [
    'It "asserts after backtick continuation" {',
    "  $out = Invoke-Thing `",
    '    -Path "C:\\dir\\" `',
    '    -Label "ok"',
    '  $out | Should -Be "ok"',
    "}",
    'It "asserts before backtick continuation" {',
    "  $actual | Should -Be 1",
    "  $cleanup = Remove-Thing `",
    '    -Path "C:\\tmp\\file"',
    "}",
    'It "empty block after backtick block still fails" {',
    "  $x = 1 `",
    "    + 2",
    "}",
    'It "handles backtick escapes and comments" {',
    "  # don't treat apostrophe in comment as quote",
    "  $raw = Write-Output `{not-a-brace`}",
    '  $quoted = "say `"hi`" {still-in-string}"',
    "  $single = 'don''t {close}'",
    "  $quoted | Should -Be $single",
    "}",
    'It "empty with mid-token hash" { Write-Output foo#bar }',
    'It "empty with mid-token block opener" { Write-Output foo<#bar }',
  ].join("\n");
  const psFindings = evaluateCantFailTests(
    [{ path: "modules/Sample.Tests.ps1", content: psContent }],
    "error",
  );
  assert.deepEqual(
    psFindings.map(({ name, kind }) => [name, kind]),
    [
      ["empty block after backtick block still fails", "zero-assertion"],
      ["empty with mid-token hash", "zero-assertion"],
      ["empty with mid-token block opener", "zero-assertion"],
    ],
  );

  const jsContent = [
    'test("template literal braces stay quoted", () => {',
    "  const text = `unbalanced } brace`;",
    '  expect(text).toContain("brace");',
    "});",
    'test("empty after template literal still fails", () => {',
    "  const x = `still } quoted`;",
    "});",
  ].join("\n");
  const jsFindings = evaluateCantFailTests(
    [{ path: "src/template.test.ts", content: jsContent }],
    "error",
  );
  assert.deepEqual(
    jsFindings.map(({ name, kind }) => [name, kind]),
    [["empty after template literal still fails", "zero-assertion"]],
  );
});

test("Go failure guards check the result even when the failure call is skipped", () => {
  const checks = {
    Compare: 'if got != want { t.Errorf("got %v", got) }',
    Error: 'if err := run(); err != nil {\n    t.Fatalf("run: %v", err)\n  }',
    Predicate: 'if !bytes.Equal(a, b) {\n    t.Fatal("mismatch")\n  }',
    Bounds: "if len(out) < 2 {\n    t.FailNow()\n  }",
    Nested: 'if enabled {\n    if got != want { t.Error("bad") }\n  }',
    Optional: "if enabled {\n    require.Equal(t, want, got)\n  }",
    Constant: "if false { t.Fail() }",
    InlineNested: 'if false { if got != want { t.Error("bad") } }',
    Never: "if false && got != want { t.Fatal(got) }",
    Self: "if got != got { t.Fail() }",
    Static: "if 1 != 2 { t.FailNow() }",
    Negative: "if !true { t.Fail() }",
    InlineReturn: "if skip { return }\n  if got != want { t.Fail() }",
    Composite: "if x != y { t.Error([]int{1, 2}) }",
    String: 'if got == "bad" { t.Fail() }',
    Gated: 'if enabled && got != want { t.Fatal("bad") }',
    Blocked: "if got != want && false { t.Fail() }",
    Callback:
      "handler := func() {\n    if ready { return }\n  }\n  require.Equal(t, want, got)",
    CallbackReturn:
      "handler := func() bool {\n    return true\n  }\n  if !handler() { t.Fatal() }",
    AfterCallback:
      "handler := func() {}\n  if skip { return }\n  if got != want { t.Fail() }",
    Early: "if skip {\n    return\n  }\n  if got != want { t.Fail() }",
    Empty: "_ = got",
  };
  const content = Object.entries(checks)
    .map(([name, body]) => `func Test${name}(t *testing.T) {\n  ${body}\n}`)
    .join("\n");
  const findings = evaluateCantFailTests(
    [{ path: "guards_test.go", content }],
    "error",
  );
  assert.deepEqual(
    findings.map(({ name, kind }) => [name, kind]),
    [
      ["TestNested", "conditional-assertion"],
      ["TestOptional", "conditional-assertion"],
      ["TestConstant", "conditional-assertion"],
      ["TestInlineNested", "conditional-assertion"],
      ["TestNever", "conditional-assertion"],
      ["TestSelf", "conditional-assertion"],
      ["TestStatic", "conditional-assertion"],
      ["TestNegative", "conditional-assertion"],
      ["TestInlineReturn", "conditional-assertion"],
      ["TestGated", "conditional-assertion"],
      ["TestBlocked", "conditional-assertion"],
      ["TestAfterCallback", "conditional-assertion"],
      ["TestEarly", "conditional-assertion"],
      ["TestEmpty", "zero-assertion"],
    ],
  );
});

test("diff mutation report reports surviving mutants advisory-only without percentage gate", () => {
  const report = evaluateDiffMutationReport({
    changedFiles: ["src/changed.ts"],
    mutationReport: {
      files: [
        {
          path: "src/changed.ts",
          killed: 0,
          survived: 2,
          survivingMutants: [
            { mutator: "ConditionalExpression", line: 12 },
            { mutator: "ArithmeticOperator", line: 15 },
          ],
        },
        { path: "src/untouched.ts", killed: 0, survived: 10 },
      ],
    },
  });
  assert.equal(report.status, "reported");
  assert.equal(report.survived, 2);
  assert.equal(report.findings.length, 2);

  const policy = evaluatePolicyRatchets({
    files: [{ path: "src/changed.ts", content: "export const ok = 1;\n" }],
    changedFiles: ["src/changed.ts"],
    mutationReport: {
      files: [{ path: "src/changed.ts", killed: 0, survived: 3 }],
    },
    mode: "enforcing",
  });
  assert.equal(policy.ok, true);
  assert.equal(policy.blockingFindings.length, 0);
  assert.equal(policy.advisoryFindings.length, 1);
});

test("monotonic ratchets block regressions against base while allowing existing baseline", () => {
  const baseFiles = [
    {
      path: "src/app.ts",
      content: "export function f(a, b, c, d, e, f) { return a; }\n",
    },
    {
      path: ".github/workflows/ci.yml",
      content: "steps:\n  - run: |\n      echo 1\n      echo 2\n",
    },
  ];
  const headFiles = [
    {
      path: "src/app.ts",
      content: "export function f(a, b, c, d, e, f, g) { return a; }\n",
    },
    {
      path: ".github/workflows/ci.yml",
      content: "steps:\n  - run: |\n      echo 1\n      echo 2\n",
    },
    {
      path: "packages/automation-core/src/capabilities/repository-checks/README.md",
      content: "x".repeat(6000),
    },
  ];
  const result = evaluatePolicyRatchets({
    files: headFiles,
    baseFiles,
    mode: "auto",
  });
  assert.equal(result.ok, false);
  assert.equal(
    result.blockingFindings.some((f) => f.rule === "max-params"),
    true,
  );
  assert.equal(
    result.blockingFindings.some((f) => f.rule === "context-budget"),
    true,
  );
  assert.equal(evaluateContextBudgets(headFiles).length, 1);
  assert.equal(evaluateFunctionParams(headFiles, 5).length, 1);
  assert.equal(evaluateInlineRunLines(baseFiles, 1).length, 1);
  assert.equal(
    evaluateInlineScriptLines(
      [
        {
          path: ".github/workflows/ci.yml",
          content:
            "steps:\n  - uses: actions/github-script@v7\n    with:\n      script: |\n        const a = 1;\n        const b = 2;\n",
        },
      ],
      1,
    ).length,
    1,
  );
  assert.equal(
    evaluateDeepParentTraversals([
      {
        path: "src/a.ts",
        content: `import "${["..", "..", "..", "x"].join("/")}";`,
      },
    ]).length,
    1,
  );
  const deepTraversal = `${["..", "..", "..", "..", "lib", "media-render"].join("/")}`;
  assert.equal(
    evaluateDeepParentTraversals([
      {
        path: "plugins/knowledge/skills/video-digest/extraction/package-lock.json",
        content: JSON.stringify({ packages: { [deepTraversal]: {} } }),
      },
      {
        path: "npm-shrinkwrap.json",
        content: JSON.stringify({ packages: { [deepTraversal]: {} } }),
      },
      {
        path: "sub/pnpm-lock.yaml",
        content: `importers:\n  ${deepTraversal}:\n    dependencies: {}\n`,
      },
      {
        path: "src/packages.lock.json",
        content: JSON.stringify({ dependencies: { path: deepTraversal } }),
      },
    ]).length,
    0,
  );
  assert.equal(
    evaluateDeepParentTraversals([
      {
        path: "plugins/example/package.json",
        content: JSON.stringify({
          dependencies: { local: `file:${deepTraversal}` },
        }),
      },
    ]).length,
    1,
  );
});

test("evaluateFunctionParams keeps destructured options objects with arrow defaults as one parameter", () => {
  const content = [
    "export async function runDaily({",
    "  steps,",
    "  table = STEP_TABLE,",
    "  statePath,",
    "  counts = { requests: {}, credits: 0 },",
    "  now = () => new Date(),",
    "  clock = Date.now,",
    "  log = console.log,",
    "  full = false,",
    "  noConsensus = false,",
    "}) {}",
    "function sandbox(t, { a = 1, onRun = (c) => write(c), b = 2 > 1, c = 3, d = 4, e = 5, f = 6 } = {}) {}",
    "function typedGeneric(map: Map<string, number>, items: Array<Record<string, boolean>>, flag: boolean) {}",
    "function genericDefault(map = new Map<string, number>(), flag = 1) {}",
    "function realSix(a: number, b: number, c: number, d: number, e: number, f: number) {}",
    "function sixWithDestructuredLessThan({ compare = (a, b) => a < b } = {}, b, c, d, e, f) {}",
    "function sixWithDefaultLessThan(flag = a < b, other = c > d, c, d, e, f) {}",
    "function sixWithTightComparison(a = x<y, b = z>w, c, d, e, f) {}",
  ].join("\n");
  const findings = evaluateFunctionParams(
    [{ path: "tools/daily.ts", content }],
    5,
  );
  assert.deepEqual(
    findings.map(({ name, actual }) => [name, actual]),
    [
      ["realSix", 6],
      ["sixWithDestructuredLessThan", 6],
      ["sixWithDefaultLessThan", 6],
      ["sixWithTightComparison", 6],
    ],
  );
});

test("static-analysis parsers handle ast-grep and golangci and checks-summary covers run-checks tools", () => {
  const astFindings = parseAstGrepJsonFindings(
    JSON.stringify([
      {
        file: "./src/x.ts",
        ruleId: "no-boolean-literal-equality-ts",
        message: "Avoid comparing booleans",
        range: { start: { line: 6, column: 6 } },
      },
    ]),
  );
  assert.equal(astFindings.length, 1);
  assert.equal(astFindings[0]?.line, 7);
  assert.equal(astFindings[0]?.tool, "ast-grep");

  const goFindings = parseGolangciJsonFindings(
    JSON.stringify({
      Issues: [
        {
          FromLinter: "gocyclo",
          Text: "cyclomatic complexity 17 is high",
          Pos: { Filename: "pkg/a.go", Line: 42 },
        },
      ],
    }),
  );
  assert.equal(goFindings.length, 1);
  assert.equal(goFindings[0]?.tool, "golangci");
  assert.equal(goFindings[0]?.line, 42);

  const ratchet = evaluateStaticAnalysisRatchet({
    tool: "golangci",
    findings: goFindings,
    baseFindings: [],
    changedFiles: ["pkg/a.go"],
    mode: "auto",
  });
  assert.equal(ratchet.ok, false);
  assert.equal(ratchet.blockingFindings.length, 1);

  assert.ok(DEFAULT_PARALLEL_CHECK_IDS.includes("policy-ratchets"));
  assert.ok(DEFAULT_PARALLEL_CHECK_IDS.includes("ast-grep"));
  assert.ok(DEFAULT_PARALLEL_CHECK_IDS.includes("golangci"));
  const summary = evaluateChecksOutcome({
    outcomes: {
      "policy-ratchets": "success",
      "ast-grep": "failure",
      golangci: "skipped",
    },
  });
  assert.equal(summary.outcome, "failure");
  assert.deepEqual(summary.failedChecks, ["ast-grep"]);
  assert.match(
    summary.failureMessage,
    /^Failed: ast-grep\. Open the step .* fix the lines .* Not a fix: /u,
  );
  assert.equal(
    evaluateChecksOutcome({ outcomes: { "ast-grep": "success" } })
      .failureMessage,
    "",
  );
});

test("static-analysis parsers handle ty, hadolint, yamllint, and tombi outputs", () => {
  const tyFindings = parseTyConciseFindings(
    "/repo/src/app.py:12:5: error[invalid-return-type] expected str, found int\nFound 1 diagnostic\n",
    "/repo",
  );
  assert.equal(tyFindings.length, 1);
  assert.deepEqual(tyFindings[0], {
    tool: "ty",
    file: "src/app.py",
    line: 12,
    code: "invalid-return-type",
    message: "expected str, found int",
  });

  const hadolintFindings = parseHadolintJsonFindings(
    JSON.stringify([
      {
        file: "/repo/Dockerfile",
        line: 4,
        code: "DL3006",
        message: "Always tag the version of an image explicitly",
      },
    ]),
    "/repo",
  );
  assert.equal(hadolintFindings.length, 1);
  assert.deepEqual(hadolintFindings[0], {
    tool: "hadolint",
    file: "Dockerfile",
    line: 4,
    code: "DL3006",
    message: "Always tag the version of an image explicitly",
  });

  const yamlFindings = parseYamllintParsableFindings(
    '/repo/.github/config.yaml:8:1: [error] duplication of key "a" (key-duplicates)\n',
    "/repo",
  );
  assert.equal(yamlFindings.length, 1);
  assert.deepEqual(yamlFindings[0], {
    tool: "yamllint",
    file: ".github/config.yaml",
    line: 8,
    code: "key-duplicates",
    message: 'duplication of key "a"',
  });

  const tombiFindings = parseTombiGithubFindings(
    "::error file=/repo/pyproject.toml,line=3,endLine=3,title=tombi (syntax/expected-bracket-end)::/repo/pyproject.toml:3:5: expected ']'\n",
    "/repo",
  );
  assert.equal(tombiFindings.length, 1);
  assert.deepEqual(tombiFindings[0], {
    tool: "tombi",
    file: "pyproject.toml",
    line: 3,
    code: "syntax/expected-bracket-end",
    message: "/repo/pyproject.toml:3:5: expected ']'",
  });
});

test("evaluatePolicyRatchets enforces exact contextBudgets byte and line limits", () => {
  const ratchets = {
    mode: "auto" as const,
    contextBudgets: {
      "AGENTS.md": { maxBytes: 20, maxLines: 2 },
    },
  };
  const enforcing = evaluatePolicyRatchets({
    files: [{ path: "AGENTS.md", content: "line one\nline two\nline three\n" }],
    ratchets,
    mode: "enforcing",
  });
  assert.equal(enforcing.ok, false);
  assert.equal(enforcing.blockingFindings.length, 2);
  assert.ok(
    enforcing.blockingFindings.some((f) => f.message.includes("bytes > 20")),
  );
  assert.ok(
    enforcing.blockingFindings.some((f) => f.message.includes("lines > 2")),
  );

  const unchanged = evaluatePolicyRatchets({
    files: [{ path: "AGENTS.md", content: "a\nb\nc\n" }],
    baseFiles: [{ path: "AGENTS.md", content: "a\nb\nc\n" }],
    ratchets,
    mode: "auto",
  });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.advisoryFindings.length, 1);

  const grewLines = evaluatePolicyRatchets({
    files: [{ path: "AGENTS.md", content: "a\nb\nc\nd\n" }],
    baseFiles: [{ path: "AGENTS.md", content: "a\nb\nc\n" }],
    ratchets,
    mode: "auto",
  });
  assert.equal(grewLines.ok, false);
  assert.equal(grewLines.blockingFindings.length, 1);
});

test("resolvePolicyRatchetSettings defaults banIfFormatPacking to error and respects explicit off override", () => {
  assert.equal(DEFAULT_RATCHETS.banIfFormatPacking, "error");
  assert.equal(
    resolvePolicyRatchetSettings(undefined).banIfFormatPacking,
    "error",
  );
  assert.equal(
    resolvePolicyRatchetSettings({ banIfFormatPacking: "off" })
      .banIfFormatPacking,
    "off",
  );
});

test("DEFAULT_AUTOMATION_CONFIG.checks.ratchets stays 100% in sync with standards policy.json DEFAULT_RATCHETS", () => {
  const {
    $schema: _schema,
    schemaVersion: _sv,
    mode: _mode,
    ...standardsDefaults
  } = DEFAULT_RATCHETS as typeof DEFAULT_RATCHETS & {
    readonly $schema?: string;
    readonly schemaVersion?: number;
  };
  assert.deepEqual(
    DEFAULT_AUTOMATION_CONFIG.checks.ratchets,
    standardsDefaults,
  );
  assert.deepEqual(DEFAULT_AUTOMATION_CONFIG.checks.ratchets.contextBudgetsKb, {
    "AGENTS.md": 8,
    prompts: 3,
    spokes: 5,
  });
});

test("workflow structural scanners delegate through #automation-core/checks to the standards engine", () => {
  const workflowFile = {
    path: ".github/workflows/sample.yml",
    content: [
      "name: Sample",
      "# top comment",
      "on:",
      "  workflow_call:",
      "    inputs:",
      "      a: { type: string }",
      "      b: { type: string }",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    if: format('{0}:{1}', inputs.a, inputs.b) == 'x:y' && inputs.a != '' && inputs.b != ''",
      "    env:",
      "      SCRIPT: |",
      "        set -euo pipefail",
      '        if [ -n "$A" ]; then echo hi; fi',
      "    steps:",
      "      - uses: some-org/custom-action@v1",
      "      - run: node .github/scripts/legacy.js",
    ].join("\n"),
  };
  assert.ok(evaluateEnvScripts([workflowFile], "error").length > 0);
  assert.ok(evaluateWorkflowIfComplexity([workflowFile], 1).length > 0);
  assert.ok(evaluateIfFormatPacking([workflowFile], "error").length > 0);
  assert.ok(evaluateWorkflowAndActionInputs([workflowFile], 1, 7).length > 0);
  assert.ok(evaluateWorkflowComments([workflowFile], "error").length > 0);
  assert.ok(evaluateWorkflowLineCount([workflowFile], 5).length > 0);
  assert.ok(evaluateJobTimeouts([workflowFile], "error").length > 0);
  assert.ok(evaluateActionShaPins([workflowFile], "error").length > 0);
  assert.ok(
    evaluateLegacyGithubJs(
      [{ path: ".github/scripts/legacy.js", content: "console.log(1);\n" }],
      "error",
    ).length > 0,
  );
});
