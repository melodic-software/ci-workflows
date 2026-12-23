import { normalizeBaseBranch } from "../check-policy-ratchets/base-ref.mjs";
import {
  normalizeConfigPath,
  qualifyBaseRef,
} from "../check-policy-ratchets/ratchet-config.mjs";
import {
  BASE_FILE_UNREADABLE,
  readBaseFile,
} from "../check-static-analysis/tools/git-snapshots.mjs";

export interface BaseDocument {
  readonly source: string;
  readonly text: string;
}

export function isOnBaseBranch(
  rootDir: string,
  rawBaseRef: string,
  file: string,
): boolean {
  const baseRef = qualifyBaseRef(normalizeBaseBranch(rawBaseRef));
  return readBaseFile(rootDir, baseRef, file) !== null;
}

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
