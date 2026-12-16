/**
 * Assertion block classifiers and literal-masking helpers for `cant-fail-scanner.ts`.
 * Zero filesystem, process, or network imports.
 */

import type {
  CantFailLanguage,
  CantFailTestFinding,
} from "./cant-fail-configs.ts";
import { readCsharpFlow } from "./cant-fail-csharp.ts";
import {
  advanceFnScope,
  type FnScopeState,
  maskJsLiterals,
} from "./cant-fail-js-scope.ts";
import {
  type ConditionalState,
  getLanguageProfile,
  isInlineConditionalAssertion,
  type LanguagePatternProfile,
  trackConditionalState,
} from "./cant-fail-profiles.ts";

export {
  isRegexStart,
  maskJsLiterals,
  skipJsRegexLiteral,
} from "./cant-fail-js-scope.ts";
export { getLanguageProfile, type LanguagePatternProfile };

export interface ExtractedTestBlock {
  readonly line: number;
  /** Line number of `lines[0]`, when that is not `line`. */
  readonly bodyLine?: number;
  readonly name: string;
  readonly lines: readonly string[];
  /** Lines that continue a statement, so they can't end an `if`. */
  readonly carried?: readonly boolean[];
}

function makeTestFinding(params: {
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly kind: CantFailTestFinding["kind"];
  readonly language: CantFailLanguage;
  readonly message: string;
}): CantFailTestFinding {
  return Object.freeze({
    rule: "cant-fail-test" as const,
    severity: params.severity,
    file: params.file,
    line: params.line,
    actual: 1,
    name: params.name,
    kind: params.kind,
    language: params.language,
    message: params.message,
  });
}

function countNonMockAssertions(
  bodyLines: readonly string[],
  profile: LanguagePatternProfile,
  helperRe: RegExp | null,
): { readonly totalAssertions: number; readonly mockOnlyAssertions: number } {
  let totalAssertions = 0;
  let mockOnlyAssertions = 0;
  for (const raw of bodyLines) {
    const text = profile.language === "js-ts" ? maskJsLiterals(raw) : raw;
    if (profile.mockOnlyRe.test(text)) {
      mockOnlyAssertions += 1;
      totalAssertions += 1;
      continue;
    }
    if (profile.assertionSignalRe.test(text) || helperRe?.test(text)) {
      totalAssertions += 1;
    }
  }
  return { totalAssertions, mockOnlyAssertions };
}

function isAssertionLine(
  text: string,
  profile: LanguagePatternProfile,
  helperRe: RegExp | null,
): boolean {
  return (
    profile.assertionSignalRe.test(text) ||
    profile.mockOnlyRe.test(text) ||
    Boolean(helperRe?.test(text))
  );
}

function scanSingleBodyLine(params: {
  readonly raw: string;
  readonly lineNo: number;
  readonly blockName: string;
  readonly file: string;
  readonly severity: "error" | "warning";
  readonly profile: LanguagePatternProfile;
  readonly findings: CantFailTestFinding[];
}): void {
  if (params.profile.recomputedRe.some((re) => re.test(params.raw))) {
    params.findings.push(
      makeTestFinding({
        severity: params.severity,
        file: params.file,
        line: params.lineNo,
        name: params.blockName,
        kind: "recomputed-expectation",
        language: params.profile.language,
        message: `test "${params.blockName}" compares output against an identically recomputed expression`,
      }),
    );
  }
  if (
    params.profile.selfCompareRe.some((re) => re.test(params.raw)) ||
    params.profile.trivialAssertRe.some((re) => re.test(params.raw))
  ) {
    params.findings.push(
      makeTestFinding({
        severity: params.severity,
        file: params.file,
        line: params.lineNo,
        name: params.blockName,
        kind: "inert-assertion",
        language: params.profile.language,
        message: `test "${params.blockName}" uses an inert constant or self-comparison assertion`,
      }),
    );
  }
}

function appendConditionalSummary(params: {
  readonly file: string;
  readonly severity: "error" | "warning";
  readonly block: ExtractedTestBlock;
  readonly language: LanguagePatternProfile["language"];
  readonly assertionSeenCount: number;
  readonly earlyReturnLine: number | null;
  readonly allAssertionsConditional: boolean;
  readonly findings: CantFailTestFinding[];
}): void {
  if (params.assertionSeenCount === 0) return;
  if (params.earlyReturnLine !== null) {
    params.findings.push(
      makeTestFinding({
        severity: params.severity,
        file: params.file,
        line: params.earlyReturnLine,
        name: params.block.name,
        kind: "conditional-assertion",
        language: params.language,
        message: `test "${params.block.name}" can return early before reaching its first assertion`,
      }),
    );
  } else if (params.allAssertionsConditional) {
    params.findings.push(
      makeTestFinding({
        severity: params.severity,
        file: params.file,
        line: params.block.line,
        name: params.block.name,
        kind: "conditional-assertion",
        language: params.language,
        message: `test "${params.block.name}" only executes assertions inside conditional branches`,
      }),
    );
  }
}

function isGoFailureGuard(line: string, next: string): boolean {
  if (!/^\s*if\s/u.test(line)) return false;
  const guard = /^\s*if\s+([^{}]+)\{\s*(.*)$/u.exec(line);
  if (!guard) return false;
  const condition = (guard[1] ?? "").split(";").at(-1) ?? "";
  const predicate = condition.split("||", 1)[0]?.trim() ?? "";
  if (
    !/(?:!=|==|[<>]|^!\s*[a-zA-Z_])/u.test(predicate) ||
    predicate.includes("&&") ||
    /^([\w.]+)\s*(?:!=|==|[<>]=?)\s*\1$/u.test(predicate) ||
    !/\b(?!(?:true|false|nil|__str_\w+__)\b)[A-Za-z_]\w*/u.test(predicate)
  ) {
    return false;
  }
  const firstStatement = guard[2] || next;
  return /^\s*t\.(?:Errorf?|Fatalf?|Fail(?:Now)?)\s*\(/u.test(firstStatement);
}

function inspectBodyFlow(params: {
  readonly file: string;
  readonly severity: "error" | "warning";
  readonly block: ExtractedTestBlock;
  readonly profile: LanguagePatternProfile;
  readonly helperRe: RegExp | null;
  readonly exemptPattern: RegExp;
}): readonly CantFailTestFinding[] {
  const { block, profile, helperRe, exemptPattern } = params;
  const findings: CantFailTestFinding[] = [];
  let earlyReturnLine: number | null = null;
  let condState: ConditionalState = {
    insideConditional: false,
    depth: 0,
    startIndent: -1,
  };
  let fnScope: FnScopeState = {
    braceDepth: 0,
    fnDepths: [],
    sawFnKeyword: false,
  };
  let allAssertionsConditional = true;
  let assertionSeenCount = 0;
  let nestedDefIndent: number | null = null;

  for (let idx = 0; idx < block.lines.length; idx += 1) {
    const raw = block.lines[idx] ?? "";
    const lineNo = (block.bodyLine ?? block.line) + idx;
    const text = profile.language === "js-ts" ? maskJsLiterals(raw) : raw;
    if (profile.language === "python" && !block.carried?.[idx]) {
      nestedDefIndent = nextNestedDefIndent(raw, nestedDefIndent);
    }
    const insideNestedDef =
      nestedDefIndent !== null && indentOf(raw) > nestedDefIndent;
    const insideCallback = fnScope.fnDepths.length > 0 || insideNestedDef;
    const masked = profile.language === "go" ? maskJsLiterals(raw) : text;
    if (profile.language === "js-ts" || profile.language === "go") {
      fnScope = advanceFnScope(masked, idx === 0, fnScope, profile.language);
    }
    if (exemptPattern.test(raw)) continue;
    scanSingleBodyLine({
      raw: text,
      lineNo,
      blockName: block.name,
      file: params.file,
      severity: params.severity,
      profile,
      findings,
    });
    if (profile.language === "csharp") continue;
    if (
      !insideCallback &&
      assertionSeenCount === 0 &&
      earlyReturnLine === null &&
      profile.earlyReturnRe.test(text)
    ) {
      earlyReturnLine = lineNo;
    }
    if (
      profile.language === "go" &&
      !condState.insideConditional &&
      isGoFailureGuard(masked, block.lines[idx + 1] ?? "")
    ) {
      allAssertionsConditional = false;
    }
    if (!block.carried?.[idx]) {
      condState = trackConditionalState({
        raw,
        masked: text,
        language: profile.language,
        startRe: profile.conditionalStartRe,
        currentDepth: condState.depth,
        startIndent: condState.startIndent,
      });
    }
    if (isAssertionLine(text, profile, helperRe)) {
      assertionSeenCount += 1;
      const gated =
        condState.insideConditional ||
        isInlineConditionalAssertion(text, profile, helperRe);
      if (!gated) allAssertionsConditional = false;
    }
  }
  if (profile.language === "csharp") {
    const flow = readCsharpFlow(block.lines, [
      profile.assertionSignalRe,
      profile.mockOnlyRe,
    ]);
    assertionSeenCount = flow.assertions;
    allAssertionsConditional = !flow.alwaysAsserts;
    if (flow.returnLine !== null) {
      earlyReturnLine = block.line + flow.returnLine;
    }
  }

  appendConditionalSummary({
    file: params.file,
    severity: params.severity,
    block,
    language: profile.language,
    assertionSeenCount,
    earlyReturnLine,
    allAssertionsConditional,
    findings,
  });
  return Object.freeze(findings);
}

/** Python's indent column: a form feed in the indent resets it to zero. */
function indentOf(line: string): number {
  const lead = line.slice(0, line.length - line.trimStart().length);
  return lead.length - lead.lastIndexOf("\f") - 1;
}

/**
 * The indent of the outermost `def` a Python test body is inside after `line`,
 * or null outside one: a `return` there leaves that def, not the test.
 */
function nextNestedDefIndent(
  line: string,
  current: number | null,
): number | null {
  if (line.trim() === "" || line.trimStart().startsWith("#")) return current;
  const indent = indentOf(line);
  const inside = current !== null && indent > current ? current : null;
  if (inside === null && /^\s*(?:async\s+)?def\s/u.test(line)) return indent;
  return inside;
}

/**
 * Analyze a single extracted test block across any supported language profile.
 */
export function evaluateExtractedTestBlock(params: {
  readonly file: string;
  readonly severity: "error" | "warning";
  readonly block: ExtractedTestBlock;
  readonly profile: LanguagePatternProfile;
  readonly helperRe: RegExp | null;
  readonly exemptPattern: RegExp;
}): readonly CantFailTestFinding[] {
  if (params.exemptPattern.test(params.block.lines.join("\n"))) {
    return Object.freeze([]);
  }

  const counts = countNonMockAssertions(
    params.block.lines,
    params.profile,
    params.helperRe,
  );
  if (counts.totalAssertions === 0) {
    return Object.freeze([
      makeTestFinding({
        severity: params.severity,
        file: params.file,
        line: params.block.line,
        name: params.block.name,
        kind: "zero-assertion",
        language: params.profile.language,
        message: `test "${params.block.name}" contains zero assertions`,
      }),
    ]);
  }

  const findings = [...inspectBodyFlow(params)];
  if (
    counts.mockOnlyAssertions > 0 &&
    counts.mockOnlyAssertions === counts.totalAssertions
  ) {
    findings.push(
      makeTestFinding({
        severity: params.severity,
        file: params.file,
        line: params.block.line,
        name: params.block.name,
        kind: "mock-only-oracle",
        language: params.profile.language,
        message: `test "${params.block.name}" asserts only mock interactions with no state or output oracle`,
      }),
    );
  }
  return Object.freeze(findings);
}
