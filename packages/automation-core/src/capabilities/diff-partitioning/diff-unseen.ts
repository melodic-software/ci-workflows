import { classifyDiffFile, isControlPath, movesIntoControl } from "./diff-classify.ts";
import type { ClassifiedDiffFile, DiffFileCategory, FinalizedPartition } from "./diff-types.ts";

export interface UnseenDiffFile {
  readonly filename: string;
  readonly oldFilename?: string;
  readonly reason: string;
  readonly skipped?: true;
  readonly control?: true;
}

const LEFT_OUT: Readonly<Record<Exclude<DiffFileCategory, "reviewable">, string>> = {
  binary: "git treats it as binary",
  generated_media: "generated and media files are left out",
  marked_vendored:
    ".gitattributes on the base branch marks it linguist-vendored or linguist-generated",
  skipped_path: "stages.diff-partitioning.skipPaths on the base branch leaves it out",
  submodule: "submodules are left out",
  pure_rename: "a rename that changes more than the name is left out",
  copy_unchanged: "a copy that is not identical is left out",
};

const REPLACEMENT_CHARACTER = "\uFFFD";

const PLAIN_FILE_OR_NONE: ReadonlySet<string | undefined> = new Set(["100644", "000000"]);

const isPlainName = (filename: string): boolean =>
  classifyDiffFile({ filename }).riskTier !== "A" && !filename.includes(REPLACEMENT_CHARACTER);

const isSkippedOnPurpose = (file: ClassifiedDiffFile): boolean =>
  Boolean(file.isSkippedPath) &&
  [file.oldMode, file.newMode].every((mode) => PLAIN_FILE_OR_NONE.has(mode)) &&
  [file.filename, file.oldFilename ?? file.filename].every(isPlainName);

const changesControl = ({ isSubmodule, filename, oldFilename }: ClassifiedDiffFile): boolean =>
  isSubmodule || [filename, oldFilename ?? filename].some(isControlPath);

const isSameVersion = (file: ClassifiedDiffFile): boolean =>
  file.category !== "reviewable" &&
  !movesIntoControl(file) &&
  Boolean(file.oldBlob) &&
  file.oldBlob === file.newBlob &&
  file.oldMode === file.newMode;

const isCopyOfAnotherChange = (file: ClassifiedDiffFile): boolean =>
  file.category === "copy_unchanged" && !(file.status.startsWith("C") && file.changes === 0);

function countShownLines(patchText: string, sign: "+" | "-"): number {
  const lines = patchText.split("\n");
  const firstHunk = lines.findIndex((line) => line.startsWith("@@ "));
  if (firstHunk < 0) return 0;
  return lines.slice(firstHunk).filter((line) => line.startsWith(sign)).length;
}

function patchGap({ patchText, status, additions, deletions }: ClassifiedDiffFile): string {
  if (!patchText) return "it has no diff";
  if (/^[RT]/u.test(status) && countShownLines(patchText, "-") < deletions) {
    return "its removed lines are not in the diff";
  }
  // Why: git may pair a new file with another old one here than in the list of changes.
  if (/^rename from /mu.test(patchText) && countShownLines(patchText, "+") < additions) {
    return "its added lines are not in the diff";
  }
  return patchText.includes(REPLACEMENT_CHARACTER)
    ? "it is not valid UTF-8 or contains U+FFFD"
    : "";
}

/**
 * A copy of another change in this diff counts as shown when that change is. The patch of a type
 * change, and of a rename whose old name git was not given, holds only the new version, so removed
 * lines are missing from it. Different
 * names that are not valid UTF-8 can decode to one name, and then only one of the files is in the
 * list of changes. A file from a skipped path can have merged unread, so its new name proves nothing
 * about its text. `skipped` marks a file that `skipPaths` names itself; the merge proof accepts it.
 */
export function findUnseenFiles(
  files: readonly ClassifiedDiffFile[],
  partitions: readonly FinalizedPartition[],
): readonly UnseenDiffFile[] {
  const full = partitions.filter((partition) => partition.partitionMode === "full");
  const listed = new Set(full.flatMap((partition) => partition.requiredFilesReviewed));
  const truncated = new Set(full.flatMap((partition) => partition.truncatedFiles));
  const byName = new Map(files.map((file) => [file.filename, file]));

  const partitionGap = (filename: string): string => {
    if (truncated.has(filename)) return "a line is too long and was cut";
    return listed.has(filename) ? "" : "the change is too large to show whole";
  };
  const reasonFor = (file: ClassifiedDiffFile): string => {
    if (file.filename.includes(REPLACEMENT_CHARACTER)) {
      return "its name is not valid UTF-8 or contains U+FFFD";
    }
    if (file.comesFromSkippedPath && !isSkippedOnPurpose(file)) {
      return "it comes from a path that no reviewer was shown";
    }
    if (isSameVersion(file)) return "";
    const original = (isCopyOfAnotherChange(file) && byName.get(file.oldFilename ?? "")) || file;
    return original.category === "reviewable"
      ? patchGap(original) || partitionGap(original.filename)
      : LEFT_OUT[original.category];
  };

  return Object.freeze(
    files
      .map((file) => ({
        filename: file.filename,
        ...(file.oldFilename && file.oldFilename !== file.filename
          ? { oldFilename: file.oldFilename }
          : {}),
        reason: reasonFor(file),
        ...(isSkippedOnPurpose(file) ? { skipped: true as const } : {}),
        ...(changesControl(file) ? { control: true as const } : {}),
      }))
      .filter(({ reason }) => reason !== ""),
  );
}
