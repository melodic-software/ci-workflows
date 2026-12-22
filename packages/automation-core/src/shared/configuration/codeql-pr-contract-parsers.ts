import type {
  CodeqlChecksConfig,
  CodeqlLanguage,
  PrContractChecksConfig,
  PrContractDraftPolicy,
  PrContractLinkageMode,
} from "#shared/kernel/index.ts";
import type { Rejection } from "./types.ts";
import { isPlainObject } from "./validators.ts";

const VALID_CODEQL_LANGUAGES = new Set<CodeqlLanguage>([
  "actions",
  "csharp",
  "go",
  "javascript-typescript",
  "python",
]);

const VALID_DRAFT_POLICIES = new Set<PrContractDraftPolicy>([
  "allow",
  "refuse",
]);

const VALID_LINKAGE_MODES = new Set<PrContractLinkageMode>([
  "advisory",
  "enforce",
]);

const PR_CONTRACT_BOOLEAN_KEYS = new Set([
  "enforceHoldLabel",
  "allowForks",
  "requireScope",
]);

const PR_CONTRACT_STRING_KEYS = new Set([
  "holdLabel",
  "doNotMergeLabel",
  "linkageLabel",
  "issueRefPattern",
  "prTemplatePath",
]);

const PR_CONTRACT_STRING_ARRAY_KEYS = new Set(["exemptAuthors", "types"]);

function parseCodeqlLanguageItem(
  item: unknown,
  index: number,
  seen: Set<CodeqlLanguage>,
  rejections: Rejection[],
): CodeqlLanguage | undefined {
  const itemPath = `checks.codeql.languages[${index}]`;
  if (
    typeof item !== "string" ||
    !VALID_CODEQL_LANGUAGES.has(item as CodeqlLanguage)
  ) {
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
  rejections: Rejection[],
): readonly CodeqlLanguage[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    rejections.push({
      path: "checks.codeql.languages",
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

function parseCodeqlField(
  key: string,
  value: unknown,
  out: Record<string, unknown>,
  rejections: Rejection[],
): void {
  const fieldPath = `checks.codeql.${key}`;
  if (key === "languages") {
    const languages = parseCodeqlLanguages(value, rejections);
    if (languages !== undefined) out.languages = languages;
    return;
  }
  if (key === "minRateLimitRemaining") {
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      out.minRateLimitRemaining = value;
      return;
    }
    rejections.push({
      path: fieldPath,
      message: "Expected integer >= 0",
      code: "invalid-integer",
    });
    return;
  }
  if (key === "maxAgeDays") {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      out.maxAgeDays = value;
      return;
    }
    rejections.push({
      path: fieldPath,
      message: "Expected positive number",
      code: "invalid-number",
    });
    return;
  }
  rejections.push({
    path: fieldPath,
    message: `Unknown codeql property '${key}'`,
    code: "unknown-property",
  });
}

export function parseCodeqlChecksConfig(
  raw: unknown,
  rejections: Rejection[],
): CodeqlChecksConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.codeql",
      message: "Expected checks.codeql to be an object",
      code: "invalid-object",
    });
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) {
      parseCodeqlField(key, value, out, rejections);
    }
  }
  return out as CodeqlChecksConfig;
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

function parsePrContractSpecialField(
  key: string,
  value: unknown,
  out: Record<string, unknown>,
  rejections: Rejection[],
): boolean {
  const fieldPath = `checks.prContract.${key}`;
  if (key === "draft") {
    if (
      typeof value === "string" &&
      VALID_DRAFT_POLICIES.has(value as PrContractDraftPolicy)
    ) {
      out.draft = value;
    } else {
      rejections.push({
        path: fieldPath,
        message: 'Expected "allow" or "refuse"',
        code: "invalid-enum",
      });
    }
    return true;
  }
  if (key === "linkageMode") {
    if (
      typeof value === "string" &&
      VALID_LINKAGE_MODES.has(value as PrContractLinkageMode)
    ) {
      out.linkageMode = value;
    } else {
      rejections.push({
        path: fieldPath,
        message: 'Expected "advisory" or "enforce"',
        code: "invalid-enum",
      });
    }
    return true;
  }
  if (key === "rateLimitWaitSeconds") {
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 3600
    ) {
      out.rateLimitWaitSeconds = value;
    } else {
      rejections.push({
        path: fieldPath,
        message: "Expected integer from 0 to 3600",
        code: "invalid-integer",
      });
    }
    return true;
  }
  return false;
}

function parsePrContractField(
  key: string,
  value: unknown,
  out: Record<string, unknown>,
  rejections: Rejection[],
): void {
  if (parsePrContractSpecialField(key, value, out, rejections)) {
    return;
  }
  const fieldPath = `checks.prContract.${key}`;
  if (PR_CONTRACT_BOOLEAN_KEYS.has(key)) {
    if (typeof value === "boolean") {
      out[key] = value;
      return;
    }
    rejections.push({
      path: fieldPath,
      message: "Expected boolean value",
      code: "invalid-boolean",
    });
    return;
  }
  if (PR_CONTRACT_STRING_KEYS.has(key)) {
    if (typeof value === "string" && value.length > 0) {
      out[key] = value;
      return;
    }
    rejections.push({
      path: fieldPath,
      message: "Expected non-empty string",
      code: "invalid-string",
    });
    return;
  }
  if (PR_CONTRACT_STRING_ARRAY_KEYS.has(key)) {
    const parsed = parseNonEmptyStringArray(value, fieldPath, rejections);
    if (parsed !== undefined) out[key] = parsed;
    return;
  }
  rejections.push({
    path: fieldPath,
    message: `Unknown prContract property '${key}'`,
    code: "unknown-property",
  });
}

export function parsePrContractChecksConfig(
  raw: unknown,
  rejections: Rejection[],
): PrContractChecksConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.prContract",
      message: "Expected checks.prContract to be an object",
      code: "invalid-object",
    });
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined) {
      parsePrContractField(key, value, out, rejections);
    }
  }
  return out as PrContractChecksConfig;
}
