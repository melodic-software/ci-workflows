/**
 * Cross-language assertion/antipattern regex profiles for `cant-fail-scanner.ts`.
 * Covers JS/TS, Python, C#, Go, Bash, and PowerShell. Zero I/O.
 */

import type { CantFailLanguage } from "./cant-fail-configs.ts";

export interface LanguagePatternProfile {
  readonly language: Exclude<CantFailLanguage, "config">;
  readonly assertionSignalRe: RegExp;
  readonly mockOnlyRe: RegExp;
  readonly trivialAssertRe: readonly RegExp[];
  readonly selfCompareRe: readonly RegExp[];
  readonly conditionalStartRe: RegExp;
  readonly earlyReturnRe: RegExp;
  readonly recomputedRe: readonly RegExp[];
}

const SHARED_SELF_COMPARE_RES = Object.freeze([
  /\bassert\s*\.\s*(?:deepStrictEqual|strictEqual|deepEqual|equal)\s*\(\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*,\s*\1\s*(?:,|\))/u,
  /\bexpect\s*\(\s*([A-Za-z_$][A-Za-z0-9_$.]*)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/u,
  /\bAssert\s*\.\s*Equal\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*,\s*\1\s*\)/u,
  /^\s*assert\s+([A-Za-z_][A-Za-z0-9_.]*)\s*==\s*\1\s*(?:#.*)?$/u,
  /\[\s*"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?"\s*(?:=|==|-eq)\s*"\$\{?\1\}?"\s*\]/u,
  /\$([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*Should\s+-Be(?:Exactly)?\s+\$\1\b/iu,
]);

const RECOMPUTED_RES = Object.freeze([
  /\bexpect\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*\s*\([^)]+\))\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/u,
  /\bAssert\s*\.\s*Equal\s*\(\s*([A-Za-z_][A-Za-z0-9_]*\s*\([^)]+\))\s*,\s*\1\s*\)/u,
  /^\s*assert\s+([A-Za-z_][A-Za-z0-9_]*\s*\([^)]+\))\s*==\s*\1\s*(?:#.*)?$/u,
]);

const PROFILES: Readonly<
  Record<Exclude<CantFailLanguage, "config">, LanguagePatternProfile>
> = Object.freeze({
  "js-ts": {
    language: "js-ts",
    assertionSignalRe:
      /\b(?:assert[A-Za-z0-9_.]*|expect[A-Za-z0-9_.]*|should|verify[A-Za-z0-9_]*|t\.assert|t\.test|fail)\b|\bthrow\s+new\s+/u,
    mockOnlyRe:
      /\bexpect\([^)]+\)\s*(?:\.\s*not\s*)?\.\s*toHaveBeenCalled(?:Times|With|LastCalledWith|NthCalledWith)?\s*\(/u,
    trivialAssertRe: Object.freeze([
      /\bassert\s*\.\s*ok\s*\(\s*true\s*(?:,|\))/u,
      /\bassert\s*\.\s*equal\s*\(\s*true\s*,\s*true\s*\)/u,
      /\bexpect\s*\(\s*(?:true|1)\s*\)\s*\.\s*to(?:Be|Equal|StrictEqual)\s*\(\s*(?:true|1)\s*\)/u,
      /\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)/u,
    ]),
    selfCompareRe: SHARED_SELF_COMPARE_RES,
    conditionalStartRe: /^\s*if\s*\(/u,
    earlyReturnRe: /^\s*return\b/u,
    recomputedRe: RECOMPUTED_RES,
  },
  python: {
    language: "python",
    assertionSignalRe:
      /\b(?:assert|pytest\.raises|pytest\.fail|self\.assert[A-Za-z0-9_]*|self\.fail)\b/u,
    mockOnlyRe:
      /\.\s*assert_(?:called|called_once|called_with|called_once_with|any_call|has_calls|not_called)\s*\(/u,
    trivialAssertRe: Object.freeze([
      /^\s*assert\s+(?:True|1)\s*(?:#.*)?$/u,
      /\bself\s*\.\s*assertTrue\s*\(\s*True\s*\)/u,
    ]),
    selfCompareRe: SHARED_SELF_COMPARE_RES,
    conditionalStartRe: /^\s*if\s+.+:/u,
    earlyReturnRe: /^\s*return\b/u,
    recomputedRe: RECOMPUTED_RES,
  },
  csharp: {
    language: "csharp",
    assertionSignalRe:
      /\b(?:Assert\.[A-Za-z0-9_]+|Throws(?:Async)?<|Throws\.|CollectionAssert\.[A-Za-z0-9_]+|StringAssert\.[A-Za-z0-9_]+)\b|\.Should\s*\(|(?:\.Should(?:Not)?(?:AllBe|Be|Contain|EndWith|Have|Match|Satisfy|StartWith|Throw)(?:[A-Z_][A-Za-z0-9_]*)?|\bShould\.(?:(?:Not)?Throw(?:Exactly)?(?:Async)?|CompleteIn|Satisfy)|\bDynamicShould\.(?:Throw|HaveProperty))(?:<|\s*\()/u,
    mockOnlyRe: /\.\s*Verify(?:All|NoOtherCalls)?\s*\(/u,
    trivialAssertRe: Object.freeze([
      /\bAssert\s*\.\s*True\s*\(\s*true\s*(?:,|\))/u,
      /\bAssert\s*\.\s*Equal\s*\(\s*(?:true|\d+)\s*,\s*(?:true|\d+)\s*\)/u,
    ]),
    selfCompareRe: SHARED_SELF_COMPARE_RES,
    conditionalStartRe: /^\s*if\s*\(/u,
    earlyReturnRe: /^\s*return\b/u,
    recomputedRe: RECOMPUTED_RES,
  },
  go: {
    language: "go",
    assertionSignalRe:
      /\b(?:t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|assert\.[A-Za-z0-9_]+|require\.[A-Za-z0-9_]+)\b/u,
    mockOnlyRe: /\.\s*AssertExpectations\s*\(/u,
    trivialAssertRe: Object.freeze([
      /\bassert\s*\.\s*True\s*\(\s*t\s*,\s*true\s*\)/u,
      /\brequire\s*\.\s*True\s*\(\s*t\s*,\s*true\s*\)/u,
    ]),
    selfCompareRe: SHARED_SELF_COMPARE_RES,
    conditionalStartRe: /^\s*if\s+.+\{/u,
    earlyReturnRe: /^\s*(?:if\s+[^{}]+\{\s*)?return\b/u,
    recomputedRe: RECOMPUTED_RES,
  },
  bash: {
    language: "bash",
    assertionSignalRe:
      /\b(?:assert_success|assert_failure|assert_output|assert_line|refute_output|fail|die)\b|(?:^|\s)(?:\[\[?|test)\s+/u,
    mockOnlyRe: /$a/u,
    trivialAssertRe: Object.freeze([
      /\[\s+true\s+\]/u,
      /\[\[\s+-n\s+["']?1["']?\s+\]\]/u,
      /^\s*assert_success\s*$/u,
    ]),
    selfCompareRe: SHARED_SELF_COMPARE_RES,
    conditionalStartRe: /^\s*if\s+/u,
    earlyReturnRe: /^\s*return(?:\s+0)?\s*(?:#.*)?$/u,
    recomputedRe: RECOMPUTED_RES,
  },
  powershell: {
    language: "powershell",
    assertionSignalRe: /\|\s*Should\b|\bthrow\b|\bAssert-[A-Za-z]+/iu,
    mockOnlyRe: /\bShould\s+-Invoke\b/iu,
    trivialAssertRe: Object.freeze([
      /\$true\s*\|\s*Should\s+-Be(?:Exactly)?\s+\$true/iu,
      /1\s*\|\s*Should\s+-Be\s+1\b/iu,
    ]),
    selfCompareRe: SHARED_SELF_COMPARE_RES,
    conditionalStartRe: /^\s*if\s*\(/iu,
    earlyReturnRe: /^\s*return\b/iu,
    recomputedRe: RECOMPUTED_RES,
  },
});

export function getLanguageProfile(
  language: Exclude<CantFailLanguage, "config">,
): LanguagePatternProfile {
  return PROFILES[language];
}

export interface ConditionalState {
  readonly insideConditional: boolean;
  readonly depth: number;
  readonly startIndent: number;
  /** C#: an `if` or `else` whose body hasn't started, and its open parentheses. */
  readonly pendingBody?: boolean;
  readonly parens?: number;
  /** C#: the body that started on this line is a `return`. */
  readonly returns?: boolean;
}

function trackIndentedConditional(params: {
  readonly raw: string;
  readonly language: "python" | "bash";
  readonly startRe: RegExp;
  readonly currentDepth: number;
  readonly startIndent: number;
}): ConditionalState {
  const trimmed = params.raw.trim();
  if (trimmed === "" || trimmed.startsWith("#")) {
    return {
      insideConditional: params.currentDepth > 0,
      depth: params.currentDepth,
      startIndent: params.startIndent,
    };
  }
  const indent = params.raw.length - params.raw.trimStart().length;
  if (params.currentDepth > 0) {
    if (
      params.language === "bash" &&
      /^\s*(?:fi|elif|else)\b/u.test(params.raw)
    ) {
      const nextDepth = trimmed.startsWith("fi") ? 0 : 1;
      return {
        insideConditional: nextDepth > 0,
        depth: nextDepth,
        startIndent: params.startIndent,
      };
    }
    if (
      params.language === "python" &&
      indent <= params.startIndent &&
      !/^(?:elif|else)\b/u.test(trimmed)
    ) {
      return { insideConditional: false, depth: 0, startIndent: -1 };
    }
  }
  if (params.startRe.test(params.raw)) {
    return { insideConditional: true, depth: 1, startIndent: indent };
  }
  return {
    insideConditional: params.currentDepth > 0,
    depth: params.currentDepth,
    startIndent: params.startIndent,
  };
}

function countBraceDelta(masked: string): {
  readonly delta: number;
  readonly sawBrace: boolean;
} {
  let delta = 0;
  let sawBrace = false;
  for (const ch of masked) {
    if (ch === "{") {
      delta += 1;
      sawBrace = true;
    } else if (ch === "}") {
      delta -= 1;
      sawBrace = true;
    }
  }
  return { delta, sawBrace };
}

export function trackConditionalState(params: {
  readonly raw: string;
  readonly masked: string;
  readonly language: Exclude<CantFailLanguage, "config">;
  readonly startRe: RegExp;
  readonly currentDepth: number;
  readonly startIndent: number;
}): ConditionalState {
  if (params.language === "python" || params.language === "bash") {
    return trackIndentedConditional({
      raw: params.raw,
      language: params.language,
      startRe: params.startRe,
      currentDepth: params.currentDepth,
      startIndent: params.startIndent,
    });
  }
  const { delta, sawBrace } = countBraceDelta(params.masked);
  if (params.currentDepth === 0 && params.startRe.test(params.raw)) {
    const nextDepth = sawBrace ? Math.max(0, delta) : 1;
    return {
      insideConditional: nextDepth > 0,
      depth: nextDepth,
      startIndent: -1,
    };
  }
  if (params.currentDepth > 0) {
    const nextDepth = Math.max(0, params.currentDepth + delta);
    return {
      insideConditional: nextDepth > 0,
      depth: nextDepth,
      startIndent: -1,
    };
  }
  return { insideConditional: false, depth: 0, startIndent: -1 };
}

const INLINE_CONDITIONAL_RES: Readonly<
  Record<Exclude<CantFailLanguage, "config">, RegExp>
> = Object.freeze({
  "js-ts": /\bif\s*\([^)]*\)/u,
  csharp: /\bif\s*\([^)]*\)/u,
  powershell: /\bif\s*\([^)]*\)/iu,
  go: /\bif\s+[^{\n]+\{/u,
  python: /\bif\s+[^:\n]+:/u,
  bash: /\bif\s+.+?;\s*then\b/u,
});

export function isInlineConditionalAssertion(
  maskedLine: string,
  profile: LanguagePatternProfile,
  helperRe: RegExp | null,
): boolean {
  const match = INLINE_CONDITIONAL_RES[profile.language].exec(maskedLine);
  if (!match) return false;
  const tail = maskedLine.slice(match.index + match[0].length);
  return (
    profile.assertionSignalRe.test(tail) ||
    profile.mockOnlyRe.test(tail) ||
    Boolean(helperRe?.test(tail))
  );
}
