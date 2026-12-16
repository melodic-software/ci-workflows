import assert from "node:assert/strict";
import test from "node:test";

import { collectPythonHelperPattern } from "./cant-fail-extractors.ts";
import { extractIndentedBlock, readPythonLayout } from "./cant-fail-python.ts";
import {
  CODEPOINT_RULES,
  DEFAULT_PARALLEL_CHECK_IDS,
  evaluateBidiUnicode,
  evaluateCantFailTests,
  evaluateChecksOutcome,
  evaluateContextBudgets,
  evaluateDeepParentTraversals,
  evaluateDiffMutationReport,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  evaluateInlineScriptLines,
  evaluatePolicyRatchets,
  evaluateStaticAnalysisRatchet,
  parseAstGrepJsonFindings,
  parseGolangciJsonFindings,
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

function scanCsharpTests(
  tests: Readonly<Record<string, string>>,
): readonly string[] {
  const methods = Object.entries(tests).map(
    ([name, body]) => `    [Fact]
    public async Task ${name}()
    {
${body}
    }
`,
  );
  const content = `public sealed class FlowTests\n{\n${methods.join("\n")}}\n`;
  return evaluateCantFailTests(
    [{ path: "tests/FlowTests.cs", content }],
    "error",
  ).map((f) => `${f.kind}:${f.name}`);
}

test("evaluateCantFailTests knows each kind of Shouldly call", () => {
  const calls = [
    "x.ShouldAllBe(n => n > 0)",
    "x.ShouldBe(1)",
    "x.ShouldContain(1)",
    'x.ShouldEndWith("a")',
    "x.ShouldHaveSingleItem()",
    'x.ShouldMatch("a")',
    "x.ShouldSatisfyAllConditions(check)",
    'x.ShouldStartWith("a")',
    "x.ShouldThrow<IOException>()",
    "x.ShouldNotBeNull()",
    "Should.Throw<IOException>(run)",
    "Should.NotThrow(run)",
    "Should.ThrowExactly<IOException>(run)",
    "await Should.ThrowAsync<IOException>(run)",
    "Should.CompleteIn(run, limit)",
    "Should.Satisfy(check)",
    "DynamicShould.Throw<IOException>(run)",
    'DynamicShould.HaveProperty(x, "a")',
  ];
  assert.deepEqual(
    scanCsharpTests(
      Object.fromEntries(
        calls.map((call, i) => [`Call${i}`, `        ${call};`]),
      ),
    ),
    [],
  );
});

const CSHARP_ASSERT = "Assert.Equal(1, Read());";

const CSHARP_ALWAYS_ASSERTS: Readonly<Record<string, string>> = {
  JumpsForwardToTheAssertion: `if (cached) { goto verify; }
    Warm();
    verify:
    ${CSHARP_ASSERT}`,
  AfterAnEmptyIf: `if (ready);
    ${CSHARP_ASSERT}`,
  InsideATryWithACatch: `try
    {
        ${CSHARP_ASSERT}
    }
    catch (IOException e)
    {
        Log(e);
    }`,
  RetriesWithABackwardGoto: `retry:
    var r = Run();
    if (r.Transient) { goto retry; }
    ${CSHARP_ASSERT}`,
  RetriesAfterACatchFilter: `try
    {
        Run();
    }
    catch (IOException e) when (e.HResult == 5)
    {
        Log(e);
    }
    ${CSHARP_ASSERT}`,
  ReturnsInsideALambda: `reader.OnGet = () =>
    {
        calls++;
        return stops();
    };
    ${CSHARP_ASSERT}`,
  ReturnsInsideALambdaOnOneBrace: `Run(async token => {
        if (token.Done) return;
        calls++;
    });
    ${CSHARP_ASSERT}`,
  ReturnsInsideADelegate: `Handle(delegate (int n)
    {
        return n;
    });
    ${CSHARP_ASSERT}`,
  ReturnsInsideALocalFunction: `void Handle(int n)
    {
        if (n > 1) return;
        calls++;
    }
    static async Task<List<int>> LoadAsync<T>(T item) where T : class
    {
        return [];
    }
    Run(Handle, LoadAsync);
    ${CSHARP_ASSERT}`,
  ReturnsAnAssertion: `return Assert.ThrowsAsync<IOException>(Read);`,
  ReturnsAfterAsserting: `if (cached)
    {
        Assert.Skip("cached");
        return;
    }
    ${CSHARP_ASSERT}`,
  ContinuesInAnEarlierLoop: `foreach (var item in items)
    {
        if (item.Skip) continue;
        if (item.Last) break;
        Warm(item);
    }
    ${CSHARP_ASSERT}`,
  BraceOnItsOwnLine: `if (Directory.Exists(path))
    {
        Directory.Delete(path);
    }
    ${CSHARP_ASSERT}`,
  NoBraces: `if (cached) Warm();
    if (cached)
        Warm(() => { calls++; });
    else if (warm)
        Cool();
    else
        Heat(new Options { Level = 1 });
    ${CSHARP_ASSERT}`,
  NestedWithoutBraces: `if (cached)
        if (warm) Cool();
        else Heat();
    ${CSHARP_ASSERT}`,
  WrappedCondition: `if (cached
        && Ready("{") && item is { Count: > 0 })
    {
        Warm('{');
    }
    ${CSHARP_ASSERT}`,
  EveryBranchAsserts: `if (cached) {
        ${CSHARP_ASSERT}
    }
    else if (warm) ${CSHARP_ASSERT}
    else
    {
        ${CSHARP_ASSERT}
    }`,
  PreprocessorElse: `#if DEBUG
    Warm();
#else
    ${CSHARP_ASSERT}
#endif`,
  ElseInAComment: `/* Warm it first,
       else it fails. { */
    ${CSHARP_ASSERT}`,
  SourceInARawString: `var source = """
        Warm();
        if (x) return;
        it's {
        """;
    ${CSHARP_ASSERT}`,
  BreaksInASwitchInALoop: `foreach (var item in items)
    {
        switch (item)
        {
            case 1: Warm(); break;
        }
        ${CSHARP_ASSERT}
    }`,
  AfterABodyThatEndsWithAnIf: `if (cached)
    {
        if (warm) Cool();
    }
    ${CSHARP_ASSERT}`,
  InsideATryInASwitch: `switch (mode)
    {
        case Mode.Fast: goto default;
        default:
            try { ${CSHARP_ASSERT} }
            finally { Cool(); }
            break;
    }`,
};

const CSHARP_MAY_NOT_ASSERT: Readonly<Record<string, string>> = {
  OnlyInsideACatchAfterAnIf: `if (!Directory.Exists(dir))
    {
        Directory.CreateDirectory(dir);
    }
    try
    {
        Run(dir);
    }
    catch (IOException e)
    {
        ${CSHARP_ASSERT}
    }`,
  OnlyInsideABareCatch: `try { Run(); }
    catch
    {
        ${CSHARP_ASSERT}
    }`,
  OnlyInsideAFilteredCatch: `try { Run(); }
    catch (IOException e) when (e.HResult > 0) { ${CSHARP_ASSERT} }`,
  OnlyInsideAnElseAfterAnEmptyIf: `if (ready); else { ${CSHARP_ASSERT} }`,
  ReturnsAfterAnAssertionInAnEarlierIf: `if (cached)
    {
        Assert.True(Warm());
    }
    if (!Ready())
    {
        return;
    }
    ${CSHARP_ASSERT}`,
  OnlyInsideAnIfAfterUnchecked: `unchecked
    {
        hash *= 31;
    }
    if (cached)
    {
        ${CSHARP_ASSERT}
    }`,
  OnlyInsideAnIf: `if (cached)
    {
        ${CSHARP_ASSERT}
    }`,
  OnlyInsideAnIfWithoutBraces: `if (cached)
        ${CSHARP_ASSERT}`,
  OnlyInsideAnElse: `if (cached)
    {
        Warm();
    }
    else
    {
        ${CSHARP_ASSERT}
    }`,
  OnlyInsideAnElseOnTheSameLine: `if (cached) Warm(); else
        ${CSHARP_ASSERT}`,
  OnlyInTheLastBranch: `if (cached) Warm();
    else if (warm) Cool();
    else ${CSHARP_ASSERT}`,
  OnlyInTheFirstTwoBranches: `if (cached) ${CSHARP_ASSERT}
    else if (warm) ${CSHARP_ASSERT}`,
  OnlyInsideANestedIf: `if (cached)
    {
        if (warm)
        {
            Warm();
        }
        ${CSHARP_ASSERT}
    }`,
  OnlyInsideASecondIfOnTheLine: `if (cached) Warm(); if (ready)
        ${CSHARP_ASSERT}`,
  OnlyInsideAPatternMatch: `if (item is { Ready: true })
    {
        ${CSHARP_ASSERT}
    }`,
  OnlyInsideAnIfAfterOtherBlocks: `#region Setup
    using (Open())
    {
        Warm();
    }
    try { Warm(); }
    catch (IOException e) when (e.HResult > 0) { Cool(); }
    finally { Cool(); }
    if (cached)
    {
        ${CSHARP_ASSERT}
    }
    #endregion`,
  OnlyInsideAnIfAfterARegion: `#region Setup
    if (cached)
    {
        ${CSHARP_ASSERT}
    }
    #endregion`,
  OnlyInsideAnIfAfterAUsingBlock: `using (Open())
    {
        Warm();
    }
    if (cached) ${CSHARP_ASSERT}`,
  OnlyInsideAnIfInACase: `switch (mode)
    {
        case Mode.Fast:
            if (cached)
            {
                ${CSHARP_ASSERT}
            }
            break;
    }`,
  AfterABraceInAString: `if (cached)
    {
        Warm("}", '}');
        ${CSHARP_ASSERT}
    }`,
  AfterABraceInAVerbatimString: `if (cached)
    {
        var json = @"{ ""a"": 1
        }";
        ${CSHARP_ASSERT}
    }`,
  AfterSemicolonsInComments: `if (cached) /* one;
        two; */ // three;
    {
        ${CSHARP_ASSERT}
    }`,
  ReturnsOnOneLine: `if (!Ready()) return;
    ${CSHARP_ASSERT}`,
  ReturnsInBracesOnOneLine: `if (!Ready())
    { return; }
    ${CSHARP_ASSERT}`,
  ReturnsAfterAnotherStatement: `if (!Ready())
    {
        Log("skip"); return;
    }
    ${CSHARP_ASSERT}`,
  ReturnsAfterAWrappedCondition: `if (!Ready()
        || cached) return;
    ${CSHARP_ASSERT}`,
  ReturnsAfterALambdaInTheCondition: `if (items.Any(n =>
        n > 1))
    {
        return;
    }
    ${CSHARP_ASSERT}`,
  ReturnsAfterADelegateOnTheLine: `if (!Ready()) { Run(delegate { calls++; });
        return;
    }
    ${CSHARP_ASSERT}`,
  ReturnsInsideAnElseIf: `if (cached) Warm();
    else if (!Ready()) return;
    ${CSHARP_ASSERT}`,
  ReturnsInsideALoop: `foreach (int n in items)
    {
        return;
    }
    ${CSHARP_ASSERT}`,
  ReturnsAfterALambda: `Run(() =>
    {
        calls++;
    });
    return;
    ${CSHARP_ASSERT}`,
  ReturnsInTheAssertingLambda: `await RunAsync(async () =>
    {
        if (!Ready()) return;
        ${CSHARP_ASSERT}
    });`,
  ContinuesInTheAssertingLoop: `foreach (var item in items)
    {
        if (item.Skip) continue;
        ${CSHARP_ASSERT}
    }`,
  ContinuesInTheAssertingForLoop: `for (int i = 0; i < 3; i++)
    {
        if (i == 1) continue;
        ${CSHARP_ASSERT}
    }`,
  BreaksInTheAssertingLoop: `do
    {
        if (Done()) { break; }
        ${CSHARP_ASSERT}
    } while (true);`,
  JumpsOverTheAssertion: `if (cached) goto end;
    ${CSHARP_ASSERT}
    end:
    Cool();`,
};

test("evaluateCantFailTests accepts C# assertions that always run", () => {
  assert.deepEqual(scanCsharpTests(CSHARP_ALWAYS_ASSERTS), []);
});

test("evaluateCantFailTests reports C# assertions that may not run", () => {
  assert.deepEqual(
    scanCsharpTests(CSHARP_MAY_NOT_ASSERT),
    Object.keys(CSHARP_MAY_NOT_ASSERT).map(
      (name) => `conditional-assertion:${name}`,
    ),
  );
});

test("evaluateCantFailTests points at the C# line that returns early", () => {
  const [finding] = evaluateCantFailTests(
    [
      {
        path: "tests/FlowTests.cs",
        content: `public class FlowTests
{
    [Fact]
    public void Skips()
    {
        if (!Ready()) return;
        ${CSHARP_ASSERT}
    }
}
`,
      },
    ],
    "error",
  );
  assert.equal(finding?.line, 6);
  assert.match(finding?.message ?? "", /can return early/u);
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

test("evaluateCantFailTests counts Shouldly calls as C# assertions", () => {
  const content = [
    "public sealed class StatusTests",
    "{",
    "    [Fact]",
    "    public async Task PageIsServed()",
    "    {",
    "        string html = await client.GetStringAsync(uri);",
    '        html.ShouldContain ("dashboard");',
    "    }",
    "",
    '    [InlineData("a", 1)]',
    "    [Theory]",
    "    public void ReadsTheCount(string key, int expected)",
    "    {",
    "        Read(key)",
    "            .ShouldBe(expected);",
    "    }",
    "",
    "    [Fact]",
    "    public void ReturnsTheDerivedType()",
    "    {",
    "        Read().ShouldBeOfType<Derived>();",
    "    }",
    "",
    "    [Fact]",
    "    public async Task RefusesACancelledRead()",
    "    {",
    "        await Should.ThrowAsync<OperationCanceledException>(() => Read(token));",
    "    }",
    "",
    "    [Fact]",
    "    public void AcceptsAnEmptyRead()",
    "    {",
    '        Should.NotThrow(() => Read(""));',
    "    }",
    "",
    "    [Fact]",
    "    public void RefusesAMissingFile()",
    "    {",
    "        Should.Throw<IOException>(() => Read(missing));",
    "    }",
    "",
    "    [Fact]",
    "    public async Task AcceptsALateRead()",
    "    {",
    "        await Should.NotThrowAsync(() => ReadAsync(late));",
    "    }",
    "",
    "    [Fact]",
    "    public void FinishesInTime()",
    "    {",
    "        Should.CompleteIn(() => Read(), limit);",
    "    }",
    "",
    "    [Fact]",
    "    public void HasTheDynamicProperty()",
    "    {",
    '        DynamicShould.HaveProperty(Read(), "Name");',
    "    }",
    "",
    "    [Fact]",
    "    public void ReadsAValidStatus()",
    "    {",
    "        Read().ShouldBe_Valid();",
    "    }",
    "",
    "    [Fact]",
    "    public void OnlyNamesTheWord()",
    "    {",
    "        // the value should be read once, see Should.Throw",
    "        bool shouldBeTrue = options.ShouldValidate;",
    "        bool fewer = options.ShouldLog < 3;",
    '        Log("ShouldBe", Should.Never);',
    "    }",
    "",
    "    [Fact]",
    "    public void OnlyCallsAPredicate()",
    "    {",
    "        policy.ShouldRetry(3);",
    "    }",
    "",
    "    [Fact]",
    "    public void ReturnsBeforeItsAssertion()",
    "    {",
    "        if (env.ShouldSkip()) {",
    "            return;",
    "        }",
    "        Read().ShouldBe(1);",
    "    }",
    "",
    "    [Fact]",
    "    public void AssertsNothing()",
    "    {",
    "        Read();",
    "    }",
    "}",
  ].join("\n");
  assert.deepEqual(
    evaluateCantFailTests(
      [{ path: "tests/StatusTests.cs", content }],
      "error",
    ).map((f) => `${f.kind}:${f.name}`),
    [
      "zero-assertion:OnlyNamesTheWord",
      "zero-assertion:OnlyCallsAPredicate",
      "conditional-assertion:ReturnsBeforeItsAssertion",
      "zero-assertion:AssertsNothing",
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
});

test("evaluateCantFailTests reads the body after a wrapped Python signature", () => {
  const content = [
    "def _check_pin(",
    "    value: int,",
    ") -> None:",
    "    assert value == 3",
    "",
    "class WrappedTests(unittest.TestCase):",
    "    def test_wrapped_asserts(",
    "        self,",
    "    ) -> None:",
    "        self.assertEqual(add(1, 2), 3)",
    "",
    "    def test_wrapped_default_with_brackets(",
    '        self, sep=")", pair=(1, 2),  # ) not the end',
    "    ) -> None:",
    "        self.assertEqual(add(*pair), 3)",
    "",
    "    def test_calls_wrapped_helper(self) -> None:",
    "        _check_pin(add(1, 2))",
    "",
    "    def test_wrapped_empty(",
    "        self,",
    "    ) -> None:",
    "        add(1, 2)",
    "",
    "    def test_wrapped_exempt(",
    "        self,  # cant-fail-ok: smoke run",
    "    ) -> None:",
    "        add(1, 2)",
    "",
    "    def test_wrapped_exempt_on_the_closing_line(",
    "        self,",
    "    ) -> None:  # cant-fail-ok: smoke run",
    "        add(1, 2)",
    "",
    "    def test_wrapped_inert(",
    "        self,",
    "    ) -> None:",
    "        assert total == total",
  ].join("\n");
  assert.deepEqual(
    evaluateCantFailTests(
      [{ path: "tests/test_wrapped.py", content }],
      "error",
    ).map((f) => `${f.kind}:${f.name}:${f.line}`),
    [
      "zero-assertion:test_wrapped_empty:20",
      "inert-assertion:test_wrapped_inert:38",
    ],
  );
});

test("evaluateCantFailTests reads past a multi-line string with dedented text", () => {
  const scan = (lines: readonly string[]) =>
    evaluateCantFailTests(
      [{ path: "tests/test_strings.py", content: lines.join("\n") }],
      "error",
    ).map((f) => `${f.kind}:${f.name}:${f.line}`);
  assert.deepEqual(
    scan([
      "class StringTests(unittest.TestCase):",
      "    def test_asserts_after_dedented_text(self):",
      '        text = f"""## Heading',
      "",
      "> don't stop here",
      '"""',
      "        self.assertIn(b'blockquote', run(text))",
      "",
      "    def test_single_quoted_block(self):",
      "        text = '''",
      'one """ two',
      "'''",
      "        self.assertTrue(run(text))",
      "",
      "    def test_quoted_comment_marker(self):",
      '        text = "# not a comment"  # """ not a string',
      "        self.assertTrue(run(text))",
      "",
      "    def test_assertion_only_in_the_text(self):",
      '        run("""',
      "def test_inner():",
      "        assert 1 == 2",
      '""")',
      "",
      "    def test_empty_after_text(self):",
      "        run()",
    ]),
    [
      "zero-assertion:test_assertion_only_in_the_text:19",
      "zero-assertion:test_empty_after_text:25",
    ],
  );
  assert.deepEqual(
    scan([
      "def test_unclosed():",
      '    run("""',
      "",
      "def test_still_read():",
      "    run()",
    ]),
    ["zero-assertion:test_unclosed:1", "zero-assertion:test_still_read:4"],
  );
});

function scanPythonTest(source: string): readonly string[] {
  return evaluateCantFailTests(
    [{ path: "tests/test_layout.py", content: source }],
    "error",
  ).map((f) => `${f.kind}:${f.name}:${f.line}`);
}

test("evaluateCantFailTests keeps a Python string from hiding a later test", () => {
  const continuedString = `def test_continued():
    x = 'a \\
    """ b'
    assert run() == x

def test_empty():
    run()

def test_continued_again():
    y = 'a \\
    """ b'
    assert run() == y
`;
  assert.deepEqual(scanPythonTest(continuedString), [
    "zero-assertion:test_empty:6",
  ]);

  const multiLineDefault = `def test_default(x="""
a
"""):
    run()

def test_empty():
    run()

def test_asserts():
    s = """
    :)
    """
    assert run(s) == 3
`;
  assert.deepEqual(scanPythonTest(multiLineDefault), [
    "zero-assertion:test_default:1",
    "zero-assertion:test_empty:6",
  ]);

  const defInString = `GOOD = """
def test_inner():
    assert x == 1"""

def test_empty():
    run(GOOD)

BAD = """
def test_other():
    pass"""
`;
  assert.deepEqual(scanPythonTest(defInString), [
    "zero-assertion:test_empty:5",
    "zero-assertion:test_other:9",
  ]);

  const quotedQuotes = `def test_quoted():
    assert run("'''")

def test_empty():
    run()

def test_block():
    assert run('''
x
''')
`;
  assert.deepEqual(scanPythonTest(quotedQuotes), [
    "zero-assertion:test_empty:4",
  ]);
});

test("evaluateCantFailTests reads Python it can't balance by indent alone", () => {
  const escapedQuote = String.raw`def test_escaped(
    x,
):
    assert run('it\'s (') == x
`;
  assert.deepEqual(scanPythonTest(escapedQuote), []);

  const joinedString = String.raw`def test_joined(
    x,
):
    assert run('a \
b') == x
`;
  assert.deepEqual(scanPythonTest(joinedString), []);

  for (const open of ["'a", '"""a']) {
    const openQuote = `def test_open():
    x = ${open}

def test_empty():
    run()  # it's
`;
    assert.deepEqual(scanPythonTest(openQuote), [
      "zero-assertion:test_open:1",
      "zero-assertion:test_empty:4",
    ]);
  }

  const openBracket = `def test_open():
    run(

def test_asserts():
    assert run() == 1
`;
  assert.deepEqual(scanPythonTest(openBracket), ["zero-assertion:test_open:1"]);

  const hiddenBrackets = `def test_open():
    run(f"{"("}")

def test_asserts():
    assert run() == 1

def test_close():
    run(f"{")"}")
`;
  assert.deepEqual(scanPythonTest(hiddenBrackets), [
    "zero-assertion:test_open:1",
    "zero-assertion:test_close:7",
  ]);

  const openToTheEnd = `def test_open():
    run(f"{"("}")

assert VERSION == 1
`;
  assert.deepEqual(scanPythonTest(openToTheEnd), [
    "zero-assertion:test_open:1",
  ]);

  const reusedQuotes = `def test_first():
    run(f"{"it's ("}")

def test_second():
    assert run(f"{"it's )"}") == 1
`;
  assert.deepEqual(scanPythonTest(reusedQuotes), [
    "zero-assertion:test_first:1",
  ]);
});

test("evaluateCantFailTests reads dedented Python continuation lines", () => {
  const asserting = `def test_string_at_column_zero():
    text = (
"""a
""")
    assert run(text) == 2

def test_dedented_list():
    y = [
1, 2,
]
    assert run(y)

def test_assertion_after_closing_quotes():
    run("""
x
""", check=lambda o: self.assertEqual(o, "b"))

def test_indented_embedded_source():
    run("""
# a comment at column zero
    assert y
    """)
`;
  assert.deepEqual(scanPythonTest(asserting), []);

  const onlyInsideAnIf = `def test_dedented_text():
    if ready():
        text = run("""
x
""")
        assert text == 1

def test_dedented_list():
    if ready():
        y = [
1,
]
        assert run(y)

def test_text_at_the_same_indent():
    if ready():
        text = run("""
    x
    """)
        assert text == 1
`;
  assert.deepEqual(scanPythonTest(onlyInsideAnIf), [
    "conditional-assertion:test_dedented_text:1",
    "conditional-assertion:test_dedented_list:8",
    "conditional-assertion:test_text_at_the_same_indent:15",
  ]);

  const assertionsInText = `def check(value):
    assert value

def test_helper_call_in_a_default(
    value=check(1),
):
    run(value)

def test_text_only():
    a = """
x
"""
    run("""
    assert y
    """)

def test_inert_text():
    assert run("""
x
""") == 3
    check("""
    assert True
    """)
`;
  assert.deepEqual(scanPythonTest(assertionsInText), [
    "zero-assertion:test_helper_call_in_a_default:4",
    "zero-assertion:test_text_only:9",
  ]);
});

test("collectPythonHelperPattern reads helper bodies as test bodies are read", () => {
  const source = `def wrapped_default(
    x="assert",
):
    pass

def text_past_a_dedent():
    run("""
x
""", """
assert y
""")

def list_past_a_dedent():
    x = [
1,
]
    assert x

def past_a_comment():
    x = 1
# note
    assert x

s = """
def in_a_string():
    assert z
"""
`;
  const layout = readPythonLayout(source.split("\n"));
  const helpers = collectPythonHelperPattern(layout, /\bassert\b/u);
  const asserting = [
    "wrapped_default",
    "text_past_a_dedent",
    "list_past_a_dedent",
    "past_a_comment",
    "in_a_string",
  ].filter((name) => helpers?.test(`${name}(`));
  assert.deepEqual(asserting, [
    "list_past_a_dedent",
    "past_a_comment",
    "in_a_string",
  ]);
  source.split("\n").forEach((line, row) => {
    const match = /^(\s*)def /u.exec(line);
    if (match === null) return;
    const block = extractIndentedBlock(layout, row, (match[1] ?? "").length);
    const name = /def (\w+)/u.exec(line)?.[1] ?? "";
    assert.equal(
      helpers?.test(`${name}(`) ?? false,
      /\bassert\b/u.test(block.lines.join("\n")),
      name,
    );
  });
});

test("evaluateCantFailTests reads nested helpers with a string that runs to the end in linear time", () => {
  const defs = Array.from(
    { length: 400 },
    (_, k) => `${" ".repeat(k)}def h():`,
  );
  const content = `${[...defs, `${" ".repeat(400)}s = """`, "x"].join("\n")}${"\n".repeat(100_000)}"""\n`;
  const before = process.threadCpuUsage();
  evaluateCantFailTests([{ path: "tests/test_big.py", content }], "error");
  const { user, system } = process.threadCpuUsage(before);
  const cpuMs = (user + system) / 1000;
  assert.ok(cpuMs < 1_000, `took ${cpuMs} ms of CPU time`);
});

test("collectPythonHelperPattern reads a file of reopened strings in linear time", () => {
  const lines: string[] = [];
  for (let n = 0; n < 2_000; n += 1) {
    lines.push("def a():", ' """#"""', ' """');
  }
  lines.push(' """');
  let reads = 0;
  const counted = new Proxy(lines, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key)) reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  collectPythonHelperPattern(readPythonLayout(counted), /\bassert\b/u);
  assert.ok(reads <= 6 * lines.length, `${String(reads)} line reads`);
});
