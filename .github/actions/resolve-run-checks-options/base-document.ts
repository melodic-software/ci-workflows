import path from "node:path";

import { normalizeBaseBranch, qualifyBaseRef } from "../check-policy-ratchets/base-ref.mjs";
import {
  BASE_FILE_UNREADABLE,
  readBaseFile,
} from "../check-static-analysis/tools/git-snapshots.mjs";

export interface BaseDocument {
  readonly source: string;
  readonly text: string;
}

export function normalizeConfigPath(rawPath: string): string {
  const raw = rawPath.trim();
  if (!raw) return "";
  const normalized = path.posix.normalize(raw.replaceAll("\\", "/"));
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.endsWith("/") ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(
      `config-path ${raw} must be a repository-relative path to a file. Fix: write it from the repository root, as in .github/automation.json. Not a fix: copying the settings to another file.`,
    );
  }
  return normalized;
}

export function readBaseText(
  rootDir: string,
  rawBaseRef: string,
  file: string,
): string | undefined {
  const baseRef = qualifyBaseRef(normalizeBaseBranch(rawBaseRef));
  const content = readBaseFile(rootDir, baseRef, file);
  if (content === null) return undefined;
  return content === BASE_FILE_UNREADABLE ? "" : content.toString("utf8");
}

export const isOnBaseBranch = (rootDir: string, rawBaseRef: string, file: string): boolean =>
  readBaseText(rootDir, rawBaseRef, file) !== undefined;

export function readBaseDocument(
  rootDir: string,
  rawBaseRef: string,
  candidates: readonly string[],
): BaseDocument | undefined {
  const branch = normalizeBaseBranch(rawBaseRef);
  const baseRef = qualifyBaseRef(branch);
  for (const candidate of candidates.map(normalizeConfigPath)) {
    const content = readBaseFile(rootDir, baseRef, candidate);
    if (content === null) continue;
    if (content === BASE_FILE_UNREADABLE) {
      throw new Error(
        `cannot read ${candidate} as a regular file at ${baseRef || JSON.stringify(rawBaseRef)}. A change may not be judged by its own check settings alone, so this run stops. Fix: re-run the job so the base branch is fetched again; if ${candidate} is a symbolic link on ${branch}, an owner replaces it there with the JSON file itself. Not a fix: editing ${candidate} in this change.`,
      );
    }
    return {
      source: `${candidate} on ${branch}`,
      text: content.toString("utf8"),
    };
  }
  return undefined;
}
