/**
 * Runner config and focused-test (`it.only`) scanners for `cant-fail-scanner.ts`.
 * Covers Playwright, pytest, Vitest, and Jest flaky-pass / `.only` guardrails.
 * Zero filesystem, process, or network imports.
 */

export type CantFailFindingKind =
  | "zero-assertion"
  | "recomputed-expectation"
  | "conditional-assertion"
  | "inert-assertion"
  | "mock-only-oracle"
  | "flaky-passes-suite"
  | "only-not-forbidden";

export type CantFailLanguage =
  | "js-ts"
  | "python"
  | "csharp"
  | "go"
  | "bash"
  | "powershell"
  | "config";

export interface CantFailTestFinding {
  readonly rule: "cant-fail-test";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly name: string;
  readonly kind: CantFailFindingKind;
  readonly language: CantFailLanguage;
  readonly message: string;
}

const EXEMPTION_RE = /(?:cant-fail-ok|audit-ignore)\s*:/u;
const PLAYWRIGHT_CFG_RE = /(?:^|\/)playwright\.config\.[cm]?[jt]s$/u;
const VITEST_CFG_RE = /(?:^|\/)vitest\.config\.[cm]?[jt]s$/u;
const JEST_CFG_RE = /(?:^|\/)jest\.(?:config|setup)\.[cm]?[jt]s$/u;
const PYTEST_CFG_RE =
  /(?:^|\/)(?:pytest\.ini|pyproject\.toml|tox\.ini|setup\.cfg)$/u;

function buildConfigFinding(params: {
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly kind: CantFailFindingKind;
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
    language: "config" as const,
    message: params.message,
  });
}

function hasExemption(lines: readonly string[], lineIdx: number): boolean {
  const current = lines[lineIdx] ?? "";
  const prev = lineIdx > 0 ? (lines[lineIdx - 1] ?? "") : "";
  return EXEMPTION_RE.test(current) || EXEMPTION_RE.test(prev);
}

function inspectPlaywrightLine(params: {
  readonly file: string;
  readonly severity: "error" | "warning";
  readonly trimmed: string;
  readonly lineNo: number;
  readonly exempt: boolean;
  readonly findings: CantFailTestFinding[];
}): { readonly sawForbidOnly: boolean; readonly sawFailOnFlaky: boolean } {
  const retryMatch = /\bretries\s*:\s*(\d+)/u.exec(params.trimmed);
  if (
    retryMatch &&
    Number.parseInt(retryMatch[1] ?? "0", 10) > 0 &&
    !params.exempt
  ) {
    params.findings.push(
      buildConfigFinding({
        severity: params.severity,
        file: params.file,
        line: params.lineNo,
        name: "playwright.retries",
        kind: "flaky-passes-suite",
        message: `Playwright config enables retries (${retryMatch[1] ?? "?"}), allowing flaky tests to pass silently`,
      }),
    );
  }

  const forbidMatch = /\bforbidOnly\s*:\s*([^,\n}]+)/u.exec(params.trimmed);
  const sawForbidOnly = Boolean(forbidMatch);
  if (
    forbidMatch &&
    /^false\b/u.test((forbidMatch[1] ?? "").trim()) &&
    !params.exempt
  ) {
    params.findings.push(
      buildConfigFinding({
        severity: params.severity,
        file: params.file,
        line: params.lineNo,
        name: "playwright.forbidOnly",
        kind: "only-not-forbidden",
        message: "Playwright config disables forbidOnly (`false`)",
      }),
    );
  }

  const flakyMatch = /\bfailOnFlakyTests\s*:\s*([^,\n}]+)/u.exec(
    params.trimmed,
  );
  const sawFailOnFlaky = Boolean(flakyMatch);
  if (
    flakyMatch &&
    /^false\b/u.test((flakyMatch[1] ?? "").trim()) &&
    !params.exempt
  ) {
    params.findings.push(
      buildConfigFinding({
        severity: params.severity,
        file: params.file,
        line: params.lineNo,
        name: "playwright.failOnFlakyTests",
        kind: "flaky-passes-suite",
        message: "Playwright config sets failOnFlakyTests to false",
      }),
    );
  }

  return { sawForbidOnly, sawFailOnFlaky };
}

function scanPlaywrightConfig(
  file: string,
  content: string,
  severity: "error" | "warning",
): readonly CantFailTestFinding[] {
  const findings: CantFailTestFinding[] = [];
  const lines = content.split(/\r?\n/u);
  let hasForbidOnly = false;
  let hasFailOnFlaky = false;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("/*")) continue;
    const seen = inspectPlaywrightLine({
      file,
      severity,
      trimmed,
      lineNo: i + 1,
      exempt: hasExemption(lines, i),
      findings,
    });
    if (seen.sawForbidOnly) hasForbidOnly = true;
    if (seen.sawFailOnFlaky) hasFailOnFlaky = true;
  }

  if (!hasForbidOnly && !EXEMPTION_RE.test(content)) {
    findings.push(
      buildConfigFinding({
        severity,
        file,
        line: 1,
        name: "playwright.forbidOnly",
        kind: "only-not-forbidden",
        message: "Playwright config omits `forbidOnly: true` / CI guard",
      }),
    );
  }
  if (!hasFailOnFlaky && !EXEMPTION_RE.test(content)) {
    findings.push(
      buildConfigFinding({
        severity,
        file,
        line: 1,
        name: "playwright.failOnFlakyTests",
        kind: "flaky-passes-suite",
        message: "Playwright config omits `failOnFlakyTests: true`",
      }),
    );
  }
  return Object.freeze(findings);
}

function scanNumericRetryConfig(params: {
  readonly file: string;
  readonly content: string;
  readonly severity: "error" | "warning";
  readonly pattern: RegExp;
  readonly settingName: string;
  readonly message: string;
}): readonly CantFailTestFinding[] {
  const findings: CantFailTestFinding[] = [];
  const lines = params.content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = params.pattern.exec(line);
    if (!match || hasExemption(lines, i)) continue;
    const count = Number.parseInt(match[1] ?? "0", 10);
    if (count > 0) {
      findings.push(
        buildConfigFinding({
          severity: params.severity,
          file: params.file,
          line: i + 1,
          name: params.settingName,
          kind: "flaky-passes-suite",
          message: params.message,
        }),
      );
    }
  }
  return Object.freeze(findings);
}

/**
 * Scan runner configs (Playwright, Vitest, Jest, pytest) for retry masking and missing `forbidOnly`.
 */
export function scanRunnerConfigFile(
  file: string,
  content: string,
  severity: "error" | "warning",
): readonly CantFailTestFinding[] {
  if (PLAYWRIGHT_CFG_RE.test(file)) {
    return scanPlaywrightConfig(file, content, severity);
  }
  if (VITEST_CFG_RE.test(file)) {
    return scanNumericRetryConfig({
      file,
      content,
      severity,
      pattern: /\bretry\s*:\s*(\d+)/u,
      settingName: "vitest.retry",
      message: "Vitest config enables `retry` retries, masking flaky failures",
    });
  }
  if (JEST_CFG_RE.test(file)) {
    return scanNumericRetryConfig({
      file,
      content,
      severity,
      pattern: /\bretryTimes\s*\(\s*(\d+)/u,
      settingName: "jest.retryTimes",
      message:
        "Jest config enables `jest.retryTimes()`, masking flaky failures",
    });
  }
  if (PYTEST_CFG_RE.test(file)) {
    return scanNumericRetryConfig({
      file,
      content,
      severity,
      pattern: /--reruns(?:=|\s+)(\d+)/u,
      settingName: "pytest.reruns",
      message:
        "Pytest configuration enables `--reruns`, masking flaky failures",
    });
  }
  return Object.freeze([]);
}
