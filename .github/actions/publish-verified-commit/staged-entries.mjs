import { execFileSync } from "node:child_process";
import process from "node:process";

import { parseGitRawCachedDiff, validateStagedEntries } from "#automation-core/code-hosting";

import { findContentRejection } from "./content-scan.mjs";

const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const ENTRY_FIX = "Fix: start the run again without this entry in the change.";

function readGit(cwd, args, encoding) {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    encoding,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
  });
}

function isTooLarge(error) {
  return error instanceof Error && error.code === "ENOBUFS";
}

/** Read the content to push. The scan reads only added lines, so a larger file can reach this point. */
export function readStagedFile(cwd, file) {
  try {
    return { contents: readGit(cwd, ["show", `:0:${file}`]), rejection: "" };
  } catch (error) {
    if (!isTooLarge(error)) throw error;
    return {
      contents: null,
      rejection: `${file} is over ${String(MAX_GIT_OUTPUT_BYTES)} bytes, so it cannot be pushed. Fix: leave it out of the change, or apply the stored patch by hand.`,
    };
  }
}

/** The one check of a staged change. The export runs it before the change is stored, the push before the commit. */
export function checkStagedChange({ cwd, standardsDir }) {
  const entries = parseGitRawCachedDiff(
    readGit(cwd, ["diff", "--cached", "--raw", "-z", "--no-renames"], "utf8"),
  );
  if (entries.length === 0) return { entries, hasExecutableModeChange: false, rejection: "" };
  const { ok, reason, hasExecutableModeChange } = validateStagedEntries(entries);
  const entryRejection = ok ? "" : `${reason.slice(0, 240)}. ${ENTRY_FIX}`;
  const rejection = findContentRejection({ cwd, standardsDir }) || entryRejection;
  return { entries, hasExecutableModeChange, rejection };
}
