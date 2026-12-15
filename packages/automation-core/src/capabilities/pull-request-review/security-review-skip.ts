/**
 * Strictly fail-closed deterministic skip evaluator for low-risk docs-only `security-review`,
 * and the check for security-sensitive changes.
 * Zero I/O, zero external imports.
 */

import type { SecurityReviewSkipDecision } from "#shared/kernel/index.ts";
import {
  NEVER_SKIP_SPEC_PATTERNS,
  SECURITY_PATH_PATTERN,
} from "./merge-risk.ts";

export const DOCS_ONLY_LOW_RISK_REASON = "docs-only-low-risk";

const DOC_ONLY_ALLOWLIST_PATTERNS = Object.freeze([
  /^docs\/(?:[^./][^/]*\/)*[^./][^/]*\.(?:md|mdx|txt)$/iu,
  /^(?:README|CHANGELOG)(?:[._-][A-Za-z0-9._-]+)?\.(?:md|mdx|txt)$/iu,
  /^\.changes(?:et)?\/[^./][^/]*\.md$/iu,
]);

const GITHUB_DIRECTORY_PATTERN = /^\.github\//iu;

const NEVER_SKIP_SECURITY_PATTERNS = Object.freeze([
  ...NEVER_SKIP_SPEC_PATTERNS,
  GITHUB_DIRECTORY_PATTERN,
  /^\.(?:claude|gemini|cursor|codex|agents|githooks)\//iu,
  /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|COPILOT|SKILL|REVIEW|SECURITY)\.md$/iu,
  /^docs\/review\/owner-threat-model\.md$/iu,
  /^docs\/conventions\//iu,
]);

const ALLOWED_DOC_FILE_MODES = new Set(["", "000000", "100644"]);

export interface SecurityReviewFileInput {
  readonly filename: string;
  readonly oldFilename?: string | null | undefined;
  readonly previousFilename?: string | null | undefined;
  readonly oldMode?: string | undefined;
  readonly newMode?: string | undefined;
  readonly isBinary?: boolean | undefined;
  readonly isSubmodule?: boolean | undefined;
}

export interface ShouldSkipSecurityReviewParams {
  readonly files: readonly SecurityReviewFileInput[];
  readonly mergeRiskTier: string;
  readonly filesTruncated?: boolean;
  readonly commitsTruncated?: boolean;
}

function isAllowedDocPath(rawPath: string): boolean {
  if (typeof rawPath !== "string" || rawPath.trim() === "") return false;
  if (rawPath.includes("\0") || rawPath.includes("\\")) return false;
  if (rawPath.startsWith("/") || rawPath.startsWith("./")) return false;
  const segments = rawPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return false;
  }
  if (NEVER_SKIP_SECURITY_PATTERNS.some((re) => re.test(rawPath))) {
    return false;
  }
  return DOC_ONLY_ALLOWLIST_PATTERNS.some((re) => re.test(rawPath));
}

function isStrictlyDocOnlyFile(file: SecurityReviewFileInput): boolean {
  if (!file || typeof file !== "object") return false;
  if (file.isBinary || file.isSubmodule) return false;
  const oldMode = String(file.oldMode ?? "").trim();
  const newMode = String(file.newMode ?? "").trim();
  if (!ALLOWED_DOC_FILE_MODES.has(oldMode)) return false;
  if (!ALLOWED_DOC_FILE_MODES.has(newMode)) return false;
  if (!isAllowedDocPath(file.filename)) return false;
  const prev = file.oldFilename ?? file.previousFilename ?? null;
  if (prev !== null && prev !== "" && !isAllowedDocPath(prev)) {
    return false;
  }
  return true;
}

/**
 * Whether a change touches `.github/` or a path that the `security-path` rule matches.
 * The source of a renamed or copied file counts too. Sensitive when the files are unknown.
 */
export function isSecuritySensitiveChange(params: {
  readonly files: readonly SecurityReviewFileInput[];
  readonly filesTruncated: boolean;
}): boolean {
  if (params.filesTruncated || params.files.length === 0) return true;
  return params.files
    .flatMap((file) => [
      file.filename,
      file.oldFilename ?? "",
      file.previousFilename ?? "",
    ])
    .some(
      (name) =>
        GITHUB_DIRECTORY_PATTERN.test(name) || SECURITY_PATH_PATTERN.test(name),
    );
}

/**
 * Strictly fail-closed check for skipping LLM `security-review` on low-risk docs-only diffs.
 */
export function shouldSkipSecurityReview({
  files,
  mergeRiskTier,
  filesTruncated = false,
  commitsTruncated = false,
}: ShouldSkipSecurityReviewParams): SecurityReviewSkipDecision {
  if (filesTruncated || commitsTruncated) {
    return Object.freeze({
      skip: false,
      reason: "metadata truncated; fail-closed requires security-review",
      unskippedPaths: Object.freeze([]),
    });
  }
  if (mergeRiskTier !== "low") {
    return Object.freeze({
      skip: false,
      reason: `merge-risk tier '${String(mergeRiskTier)}' is not low`,
      unskippedPaths: Object.freeze([]),
    });
  }
  if (!Array.isArray(files) || files.length === 0) {
    return Object.freeze({
      skip: false,
      reason: "no files supplied; fail-closed requires security-review",
      unskippedPaths: Object.freeze([]),
    });
  }
  const unskippedPaths = files
    .filter((f) => !isStrictlyDocOnlyFile(f))
    .map((f) => String(f?.filename ?? "<unknown>"));
  if (unskippedPaths.length === 0) {
    return Object.freeze({
      skip: true,
      reason: DOCS_ONLY_LOW_RISK_REASON,
      unskippedPaths: Object.freeze([]),
    });
  }
  return Object.freeze({
    skip: false,
    reason: `${unskippedPaths.length} file(s) outside strict docs-only allowlist require security-review`,
    unskippedPaths: Object.freeze(unskippedPaths),
  });
}
