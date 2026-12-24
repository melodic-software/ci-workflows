import type {
  CodeqlChecksConfig,
  CodeqlLanguage,
  PrContractChecksConfig,
} from "#shared/kernel/index.ts";

import type { Rejection } from "./types.ts";
import { type FieldReaders, parseSection, readBoolean, readOneOf, readWhen } from "./validators.ts";

const VALID_CODEQL_LANGUAGES = new Set<CodeqlLanguage>([
  "actions",
  "csharp",
  "go",
  "javascript-typescript",
  "python",
]);

function parseCodeqlLanguageItem(
  item: unknown,
  index: number,
  seen: Set<CodeqlLanguage>,
  rejections: Rejection[],
): CodeqlLanguage | undefined {
  const itemPath = `checks.codeql.languages[${index}]`;
  if (typeof item !== "string" || !VALID_CODEQL_LANGUAGES.has(item as CodeqlLanguage)) {
    rejections.push({
      path: itemPath,
      message:
        'Expected CodeQL language to be "actions", "csharp", "go", "javascript-typescript", or "python"',
      code: "invalid-enum",
    });
    return undefined;
  }
  const lang = item as CodeqlLanguage;
  if (seen.has(lang)) {
    rejections.push({
      path: itemPath,
      message: `Duplicate CodeQL language '${lang}'`,
      code: "duplicate-item",
    });
    return undefined;
  }
  seen.add(lang);
  return lang;
}

function parseCodeqlLanguages(
  value: unknown,
  path: string,
  rejections: Rejection[],
): readonly CodeqlLanguage[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    rejections.push({
      path,
      message: "Expected non-empty array of CodeQL languages",
      code: "invalid-array",
    });
    return undefined;
  }
  const seen = new Set<CodeqlLanguage>();
  const languages: CodeqlLanguage[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const lang = parseCodeqlLanguageItem(value[i], i, seen, rejections);
    if (lang !== undefined) languages.push(lang);
  }
  return languages;
}

function parseNonEmptyStringArray(
  value: unknown,
  fieldPath: string,
  rejections: Rejection[],
): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    rejections.push({
      path: fieldPath,
      message: "Expected array of non-empty strings",
      code: "invalid-string-array",
    });
    return undefined;
  }
  const items: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string" || item.length === 0) {
      rejections.push({
        path: `${fieldPath}[${i}]`,
        message: "Expected non-empty string",
        code: "invalid-string",
      });
      continue;
    }
    items.push(item);
  }
  return items;
}

const readNonEmptyString = readWhen(
  (value): value is string => typeof value === "string" && value.length > 0,
  "Expected non-empty string",
  "invalid-string",
);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const CODEQL_READERS: FieldReaders<CodeqlChecksConfig> = {
  languages: parseCodeqlLanguages,
  minRateLimitRemaining: readWhen(isCount, "Expected integer >= 0", "invalid-integer"),
  maxAgeDays: readWhen(
    (value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0,
    "Expected positive number",
    "invalid-number",
  ),
};

const PR_CONTRACT_READERS: FieldReaders<PrContractChecksConfig> = {
  draft: readOneOf(["allow", "refuse"]),
  exemptAuthors: parseNonEmptyStringArray,
  enforceHoldLabel: readBoolean,
  allowForks: readBoolean,
  holdLabel: readNonEmptyString,
  titleMode: readOneOf(["enforce", "off"]),
  types: parseNonEmptyStringArray,
  requireScope: readBoolean,
  doNotMergeLabel: readNonEmptyString,
  linkageLabel: readNonEmptyString,
  linkageMode: readOneOf(["advisory", "enforce", "off"]),
  issueRefPattern: readNonEmptyString,
  prTemplatePath: readNonEmptyString,
  rateLimitWaitSeconds: readWhen(
    (value): value is number => isCount(value) && value <= 3600,
    "Expected integer from 0 to 3600",
    "invalid-integer",
  ),
};

export const parseCodeqlChecksConfig = (
  raw: unknown,
  rejections: Rejection[],
): CodeqlChecksConfig | undefined =>
  parseSection(
    raw,
    "checks.codeql",
    CODEQL_READERS,
    (key) => `Unknown codeql property '${key}'`,
    rejections,
  );

export const parsePrContractChecksConfig = (
  raw: unknown,
  rejections: Rejection[],
): PrContractChecksConfig | undefined =>
  parseSection(
    raw,
    "checks.prContract",
    PR_CONTRACT_READERS,
    (key) => `Unknown prContract property '${key}'`,
    rejections,
  );
