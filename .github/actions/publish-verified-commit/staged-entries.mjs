import { execFileSync } from "node:child_process";
import process from "node:process";

import { parseGitRawCachedDiff, validateStagedEntries } from "#automation-core/code-hosting";

import { describeUnreadFiles, scanStagedContent } from "./content-scan.mjs";

const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const ENTRY_FIX = "Fix: start the run again without this entry in the change.";

function readGit(cwd, args, encoding, input) {
  return execFileSync("git", args, {
    cwd,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" },
    encoding,
    input,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
  });
}

function isTooLarge(error) {
  return error instanceof Error && error.code === "ENOBUFS";
}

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

export function checkStagedChange({ cwd, standardsDir }) {
  const entries = parseGitRawCachedDiff(
    readGit(cwd, ["diff", "--cached", "--raw", "-z", "--no-renames"], "utf8"),
  );
  if (entries.length === 0) {
    return { entries, hasExecutableModeChange: false, rejection: "", unreadFiles: [] };
  }
  const { ok, reason, hasExecutableModeChange } = validateStagedEntries(entries);
  const entryRejection = ok ? "" : `${reason.slice(0, 240)}. ${ENTRY_FIX}`;
  const scan = scanStagedContent({ cwd, standardsDir, files: entries.map(({ path }) => path) });
  const { unreadFiles } = scan;
  const rejection = scan.rejection || entryRejection;
  return { entries, hasExecutableModeChange, rejection, unreadFiles };
}

function findOldPaths(cwd, entries) {
  const fields = readGit(
    cwd,
    ["diff", "--cached", "--name-status", "-z", "-M", "-B", "-l0", "--diff-filter=R"],
    "utf8",
  ).split("\0");
  const deleted = new Set(entries.filter(({ status }) => status === "D").map(({ path }) => path));
  const oldPaths = new Map();
  for (let at = 0; at + 2 < fields.length; at += 3) {
    const [, oldPath, newPath] = fields.slice(at, at + 3);
    if (deleted.has(oldPath)) oldPaths.set(newPath, oldPath);
  }
  return oldPaths;
}

export function leaveOutUnreadFiles({ cwd, standardsDir }) {
  const whole = checkStagedChange({ cwd, standardsDir });
  if (whole.unreadFiles.length === 0) return { rejection: whole.rejection, omission: "" };
  const oldPaths = findOldPaths(cwd, whole.entries);
  const leftOut = whole.unreadFiles.map(({ file, limit }) => ({
    file,
    limit,
    size: readGit(cwd, ["cat-file", "-s", `:0:${file}`], "utf8").trim(),
    oldPath: oldPaths.get(file),
  }));
  const omission = describeUnreadFiles(leftOut);
  const names = leftOut
    .flatMap(({ file, oldPath }) => (oldPath ? [file, oldPath] : [file]))
    .join("\0");
  readGit(
    cwd,
    ["reset", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul"],
    "utf8",
    names,
  );
  const rest = checkStagedChange({ cwd, standardsDir });
  const rejection = rest.entries.length === 0 ? whole.rejection : rest.rejection;
  return { rejection, omission: rejection ? "" : omission };
}
