/**
 * Pure-TS cross-language scanner detecting tautological and zero-assertion
 * ("can't-fail") tests and retry/focus misconfigurations.
 * Parity with `cant-fail-scan.sh`: JS/TS, Python, C#, Go, Bash, PowerShell.
 * Zero filesystem, process, or network imports.
 */

import {
  type CantFailFindingKind,
  type CantFailLanguage,
  type CantFailTestFinding,
  scanRunnerConfigFile,
} from "./cant-fail-configs.ts";
import {
  collectJsHelperPattern,
  collectPythonHelperPattern,
  extractBraceBlock,
} from "./cant-fail-extractors.ts";
import {
  type ExtractedTestBlock,
  evaluateExtractedTestBlock,
  getLanguageProfile,
  maskJsLiterals,
} from "./cant-fail-patterns.ts";
import { extractIndentedBlock, readPythonLayout } from "./cant-fail-python.ts";
import type { FileContentInput } from "./ratchet-scanners.ts";

export {
  type CantFailFindingKind,
  type CantFailLanguage,
  type CantFailTestFinding,
  maskJsLiterals,
};

const SKIP_SCAN_PATH_RE =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__)\//u;
const EXEMPTION_RE = /(?:cant-fail-ok|audit-ignore)\s*:/u;

const JS_TS_TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const PY_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/u;
const CS_TEST_FILE_RE = /(?:^|\/)(?:[^/]*Tests?|Test[^/]*)\.cs$/u;
const GO_TEST_FILE_RE = /(?:^|\/)[^/]+_test\.go$/u;
const BASH_TEST_FILE_RE =
  /(?:^|\/)(?:[^/]+\.bats|test_[^/]+\.sh|[^/]+_test\.sh|tests\/[^/]+\.sh)$/u;
const PS_TEST_FILE_RE = /(?:^|\/)[^/]+\.Tests\.ps1$/iu;

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function scanFocusedJsTests(
  file: string,
  lines: readonly string[],
  severity: "error" | "warning",
): readonly CantFailTestFinding[] {
  const findings: CantFailTestFinding[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (EXEMPTION_RE.test(line)) continue;
    const masked = maskJsLiterals(line);
    if (
      /\b(?:it|test|describe)\.only\s*\(|\bf(?:it|describe)\s*\(/u.test(masked)
    ) {
      findings.push(
        Object.freeze({
          rule: "cant-fail-test" as const,
          severity,
          file,
          line: i + 1,
          actual: 1,
          name: "focused-test",
          kind: "only-not-forbidden" as const,
          language: "js-ts" as const,
          message:
            "focused test modifier (`.only` / `fit` / `fdescribe`) committed in suite",
        }),
      );
    }
  }
  return Object.freeze(findings);
}

function scanBraceLanguageBlocks(params: {
  readonly file: string;
  readonly lines: readonly string[];
  readonly severity: "error" | "warning";
  readonly language: "js-ts" | "csharp" | "go" | "bash" | "powershell";
  readonly headerMatcher: (
    lines: readonly string[],
    idx: number,
  ) => string | null;
  readonly helperRe: RegExp | null;
}): readonly CantFailTestFinding[] {
  const profile = getLanguageProfile(params.language);
  const findings: CantFailTestFinding[] = [];
  for (let i = 0; i < params.lines.length; i += 1) {
    const testName = params.headerMatcher(params.lines, i);
    if (testName === null) continue;
    const block = extractBraceBlock(
      params.lines,
      i,
      240,
      params.language === "js-ts"
        ? "js-callback"
        : params.language === "powershell"
          ? "powershell"
          : "default",
    );
    if (!block) continue;
    const extracted: ExtractedTestBlock = {
      line: i + 1,
      name: testName,
      lines: block.lines,
    };
    findings.push(
      ...evaluateExtractedTestBlock({
        file: params.file,
        severity: params.severity,
        block: extracted,
        profile,
        helperRe: params.helperRe,
        exemptPattern: EXEMPTION_RE,
      }),
    );
  }
  return Object.freeze(findings);
}

function scanPythonFile(
  file: string,
  lines: readonly string[],
  severity: "error" | "warning",
): readonly CantFailTestFinding[] {
  const profile = getLanguageProfile("python");
  const layout = readPythonLayout(lines);
  const helperRe = collectPythonHelperPattern(
    layout,
    profile.assertionSignalRe,
  );
  const findings: CantFailTestFinding[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/u.exec(
      lines[i] ?? "",
    );
    if (!match) continue;
    const indent = (match[1] ?? "").length;
    const block = extractIndentedBlock(layout, i, indent);
    const parameterLines = lines.slice(i + 1, block.bodyIndex);
    if (EXEMPTION_RE.test([...parameterLines, ...block.comments].join("\n"))) {
      i = block.endIndex;
      continue;
    }
    findings.push(
      ...evaluateExtractedTestBlock({
        file,
        severity,
        block: {
          line: i + 1,
          bodyLine: block.bodyIndex + 1,
          name: match[2] ?? "test",
          lines: block.lines,
          carried: block.carried,
        },
        profile,
        helperRe,
        exemptPattern: EXEMPTION_RE,
      }),
    );
    i = block.endIndex;
  }
  return Object.freeze(findings);
}

function scanFileByLanguage(
  file: string,
  content: string,
  severity: "error" | "warning",
): readonly CantFailTestFinding[] {
  const configFindings = scanRunnerConfigFile(file, content, severity);
  if (configFindings.length > 0) return configFindings;

  const lines = content.split(/\r?\n/u);
  if (JS_TS_TEST_FILE_RE.test(file)) {
    const profile = getLanguageProfile("js-ts");
    const helperRe = collectJsHelperPattern(lines, profile.assertionSignalRe);
    const blockFindings = scanBraceLanguageBlocks({
      file,
      lines,
      severity,
      language: "js-ts",
      helperRe,
      headerMatcher: (allLines, idx) => {
        const m =
          /^\s*(?:test|it)(?:\.(?:skip|only|concurrent))?\s*\(\s*(['"`])(.+?)\1\s*,/u.exec(
            allLines[idx] ?? "",
          );
        return m ? (m[2] ?? "anonymous") : null;
      },
    });
    return Object.freeze([
      ...blockFindings,
      ...scanFocusedJsTests(file, lines, severity),
    ]);
  }
  if (PY_TEST_FILE_RE.test(file)) return scanPythonFile(file, lines, severity);
  if (CS_TEST_FILE_RE.test(file)) {
    return scanBraceLanguageBlocks({
      file,
      lines,
      severity,
      language: "csharp",
      helperRe: null,
      headerMatcher: (allLines, idx) => {
        const prev = idx > 0 ? (allLines[idx - 1] ?? "") : "";
        const line = allLines[idx] ?? "";
        const hasAttr =
          /\[(?:Fact|Theory|Test|TestMethod)\b/u.test(prev) ||
          /\[(?:Fact|Theory|Test|TestMethod)\b/u.test(line);
        if (!hasAttr) return null;
        const m =
          /\b(?:public|private|internal)?\s*(?:async\s+)?(?:Task|void)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
            line,
          );
        return m ? (m[1] ?? "TestMethod") : null;
      },
    });
  }
  if (GO_TEST_FILE_RE.test(file)) {
    return scanBraceLanguageBlocks({
      file,
      lines,
      severity,
      language: "go",
      helperRe: null,
      headerMatcher: (allLines, idx) => {
        const m = /^\s*func\s+(Test(?!Main\b)[A-Za-z0-9_]*)\s*\(/u.exec(
          allLines[idx] ?? "",
        );
        return m ? (m[1] ?? "Test") : null;
      },
    });
  }
  if (BASH_TEST_FILE_RE.test(file)) {
    return scanBraceLanguageBlocks({
      file,
      lines,
      severity,
      language: "bash",
      helperRe: null,
      headerMatcher: (allLines, idx) => {
        const line = allLines[idx] ?? "";
        const bats = /^\s*@test\s+["'](.+?)["']\s*\{/u.exec(line);
        if (bats) return bats[1] ?? "bats-test";
        const fn =
          /^\s*(?:function\s+)?((?:test|it)_[A-Za-z0-9_]+)\s*(?:\(\s*\))?\s*\{/u.exec(
            line,
          );
        return fn ? (fn[1] ?? "bash-test") : null;
      },
    });
  }
  if (PS_TEST_FILE_RE.test(file)) {
    return scanBraceLanguageBlocks({
      file,
      lines,
      severity,
      language: "powershell",
      helperRe: null,
      headerMatcher: (allLines, idx) => {
        const m = /^\s*It\s+["'](.+?)["']\s*\{/iu.exec(allLines[idx] ?? "");
        return m ? (m[1] ?? "PesterTest") : null;
      },
    });
  }
  return Object.freeze([]);
}

/**
 * Scan test files across JS/TS, Python, C#, Go, Bash, PowerShell and runner configs
 * for weak, tautological, zero-assertion, or retry-masked tests.
 */
export function evaluateCantFailTests(
  files: readonly FileContentInput[],
  mode: "off" | "warn" | "error" = "error",
): readonly CantFailTestFinding[] {
  if (mode === "off") return Object.freeze([]);
  const severity: "error" | "warning" = mode === "warn" ? "warning" : "error";
  const findings: CantFailTestFinding[] = [];
  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (SKIP_SCAN_PATH_RE.test(normalized)) continue;
    findings.push(...scanFileByLanguage(normalized, file.content, severity));
  }
  return Object.freeze(findings);
}
