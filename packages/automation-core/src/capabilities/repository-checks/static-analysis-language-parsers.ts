import type { StaticAnalysisTool } from "#shared/kernel/index.ts";

import {
  normalizeFindingPath,
  type StaticAnalysisFinding,
  safeJsonParse,
} from "./static-analysis-parsers.ts";

export const FORMAT_CODE = "format";
export const SYNTAX_ERROR_CODE = "syntax-error";
const FORMAT_FAILURE_CODE = "format-failure";
const UNDEFINED_NAME_CODE = "undefined-name";

interface FindingParts {
  readonly tool: StaticAnalysisTool;
  readonly file: string;
  readonly line?: unknown;
  readonly code: string;
  readonly message: string;
}

function toFinding({ file, line, ...parts }: FindingParts, rootDir = ""): StaticAnalysisFinding {
  const lineNumber = Number(line);
  return Object.freeze({
    ...parts,
    file: normalizeFindingPath(file, rootDir),
    ...(Number.isInteger(lineNumber) && lineNumber > 0 ? { line: lineNumber } : {}),
  });
}

interface SqruffRow {
  readonly range?: { readonly start?: { readonly line?: number } };
  readonly message?: string;
  readonly code?: string | null;
}

export function parseSqruffJsonFindings(
  jsonText: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const report = safeJsonParse(jsonText);
  if (!report || typeof report !== "object") return Object.freeze([]);
  const rowsByFile = Object.entries(report as Record<string, readonly SqruffRow[]>);
  return Object.freeze(
    rowsByFile.flatMap(([file, rows]) =>
      rows.map(({ range, message, code }) =>
        toFinding(
          {
            tool: "sqruff",
            file,
            line: range?.start?.line,
            code: code || SYNTAX_ERROR_CODE,
            message: message || "sqruff diagnostic",
          },
          rootDir,
        ),
      ),
    ),
  );
}

const UNREADABLE_SCRIPT = /^(.+\.gd):$/mu;
const UNREADABLE_REASON = /^(?:Unexpected|No terminal) .+$/mu;
const REASON_LINE = /\bline (\d+)/u;

function parseUnreadableScripts(text: string, rootDir: string): readonly StaticAnalysisFinding[] {
  const [, ...sections] = text.split(UNREADABLE_SCRIPT);
  return sections.flatMap((file, index) => {
    const isFile = index % 2 === 0;
    if (!isFile) return [];
    const message = UNREADABLE_REASON.exec(sections[index + 1] ?? "")?.[0] ?? "Cannot be parsed";
    const line = REASON_LINE.exec(message)?.[1];
    return [toFinding({ tool: "gdscript", file, line, code: SYNTAX_ERROR_CODE, message }, rootDir)];
  });
}

interface CodeQualityRow {
  readonly description?: string;
  readonly check_name?: string;
  readonly location?: { readonly path?: string; readonly lines?: { readonly begin?: number } };
}

function readCodeQualityReport(jsonText: string): readonly CodeQualityRow[] {
  const rows = safeJsonParse(jsonText);
  return Array.isArray(rows) ? (rows as readonly CodeQualityRow[]) : [];
}

export function parseGdlintFindings(
  { stdout, stderr }: { readonly stdout: string; readonly stderr: string },
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const ruleFindings = readCodeQualityReport(stdout).map(
    ({ description, check_name: code = "gdlint", location }) =>
      toFinding(
        {
          tool: "gdscript",
          file: location?.path ?? "unknown",
          line: location?.lines?.begin,
          code,
          message: description ?? code,
        },
        rootDir,
      ),
  );
  return Object.freeze([...ruleFindings, ...parseUnreadableScripts(stderr, rootDir)]);
}

const COMPLEXITY_MESSAGE =
  /^Function '(.+)' has cognitive complexity (\d+) \(max allowed: \d+\)\.$/u;
const COMPLEXITY_FIX = "Fix: move one cohesive step into its own function.";
const UNREADABLE_FILE_PREFIX = "error: Failed to process ";
const UNREADABLE_FILE_REASON = "Please check file/folder exists or check syntax";
const UNREADABLE_FILE_SUFFIX = ` - ${UNREADABLE_FILE_REASON}`;

function readComplexity(message: string): Pick<StaticAnalysisFinding, "measure"> {
  const [, subject, value] = COMPLEXITY_MESSAGE.exec(message) ?? [];
  return subject === undefined ? {} : { measure: { subject, value: Number(value) } };
}

export function parseComplexipyFindings(
  { stdout, stderr }: { readonly stdout: string; readonly stderr: string },
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const tool = "complexipy";
  const complexFunctions = readCodeQualityReport(stdout).map(
    ({ description = "", check_name: code = tool, location }) => ({
      ...toFinding(
        {
          tool,
          file: location?.path ?? "unknown",
          line: location?.lines?.begin,
          code,
          message: `${description} ${COMPLEXITY_FIX}`,
        },
        rootDir,
      ),
      ...readComplexity(description),
    }),
  );
  const unreadableFiles = stderr
    .split(/\r?\n/u)
    .filter(
      (line) => line.startsWith(UNREADABLE_FILE_PREFIX) && line.endsWith(UNREADABLE_FILE_SUFFIX),
    )
    .map((line) => line.slice(UNREADABLE_FILE_PREFIX.length, -UNREADABLE_FILE_SUFFIX.length))
    .map((file) =>
      toFinding({ tool, file, code: SYNTAX_ERROR_CODE, message: UNREADABLE_FILE_REASON }, rootDir),
    );
  return Object.freeze([...complexFunctions, ...unreadableFiles]);
}

const UNFORMATTED_PREFIX = "would reformat ";
const AFTER_SCRIPT_NAME = ": ";
const UNFORMATTABLE_REASON = "Failed to format,";

function readGdformatLine(line: string) {
  if (line.startsWith(UNFORMATTED_PREFIX)) {
    const file = line.slice(UNFORMATTED_PREFIX.length);
    return [{ file, code: FORMAT_CODE, message: "File is not formatted." }];
  }
  const nameEnd = line.indexOf(`${AFTER_SCRIPT_NAME}${UNFORMATTABLE_REASON}`);
  if (nameEnd === -1) return [];
  const message = line.slice(nameEnd + AFTER_SCRIPT_NAME.length);
  return [{ file: line.slice(0, nameEnd), code: FORMAT_FAILURE_CODE, message }];
}

export function parseGdformatFindings(
  text: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const findings = text
    .split(/\r?\n/u)
    .flatMap(readGdformatLine)
    .map((finding) => toFinding({ tool: "gdscript", ...finding }, rootDir));
  return Object.freeze([...findings, ...parseUnreadableScripts(text, rootDir)]);
}

const JQ_ERROR_PREFIX = "jq: error: ";
const IN_THIS_PROGRAM = " at <top-level>, line ";
const NAMES_WHAT_IS_MISSING = /^module not found: | is not defined\b/u;

function readJqError(text: string) {
  const placeStart = text.lastIndexOf(IN_THIS_PROGRAM);
  const isPlaced = placeStart !== -1;
  const message = isPlaced ? text.slice(0, placeStart) : text;
  return {
    message,
    line: isPlaced
      ? Number.parseInt(text.slice(placeStart + IN_THIS_PROGRAM.length), 10)
      : undefined,
    code: NAMES_WHAT_IS_MISSING.test(message) ? UNDEFINED_NAME_CODE : SYNTAX_ERROR_CODE,
  };
}

export function parseJqCompileFindings(
  text: string,
  file: string,
): readonly StaticAnalysisFinding[] {
  const errors = text
    .split(/\r?\n/u)
    .filter((line) => line.startsWith(JQ_ERROR_PREFIX))
    .map((line) => readJqError(line.slice(JQ_ERROR_PREFIX.length)));
  return Object.freeze(
    [...Map.groupBy(errors, ({ code }) => code)].flatMap(([code, [first, ...others]]) => {
      if (first === undefined) return [];
      const count = others.length === 0 ? "" : ` (and ${String(others.length)} more)`;
      return [
        toFinding({
          tool: "jq",
          file,
          line: first.line,
          code,
          message: `${first.message}${count}`,
        }),
      ];
    }),
  );
}

const NUMBERED_LINE = /^:(?<line>\d+): (?<reason>.*)$/u;

export function parseJsonLinesFindings(
  text: string,
  file: string,
): readonly StaticAnalysisFinding[] {
  const errors = text.split("\n").filter((error) => error.startsWith(`${file}:`));
  return Object.freeze(
    errors.map((error) => {
      const place = error.slice(file.length);
      const { line, reason = place.slice(1).trim() } = NUMBERED_LINE.exec(place)?.groups ?? {};
      return toFinding({
        tool: "jq",
        file,
        line,
        code: SYNTAX_ERROR_CODE,
        message: `${reason}. Fix: write one complete JSON value on each line, with no blank line.`,
      });
    }),
  );
}

export const UNCHECKED_GLTF_EXTENSION_CODE = "UNSUPPORTED_EXTENSION";
const GLTF_ERROR_SEVERITY = 0;

interface GltfIssue {
  readonly severity: number;
  readonly message: string;
  readonly code?: string;
  readonly pointer?: string;
}

export function parseGltfReport(jsonText: string): readonly StaticAnalysisFinding[] {
  const issuesByModel = (safeJsonParse(jsonText) ?? {}) as Record<string, readonly GltfIssue[]>;
  return Object.freeze(
    Object.entries(issuesByModel).flatMap(([file, issues]) =>
      issues
        .filter(
          ({ severity, code }) =>
            severity === GLTF_ERROR_SEVERITY || code === UNCHECKED_GLTF_EXTENSION_CODE,
        )
        .map(({ message, code = SYNTAX_ERROR_CODE, pointer }) =>
          toFinding({
            tool: "gltf",
            file,
            code,
            message: pointer ? `${message} (at ${pointer})` : message,
          }),
        ),
    ),
  );
}
