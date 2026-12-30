import { type DiffFileInput, movesIntoControl } from "./diff-classify.ts";

export interface EditedRename {
  readonly oldName: string;
  readonly newName: string;
}

const REPLACEMENT_CHARACTER = "\u{FFFD}";

const isEditedRename = (file: DiffFileInput): boolean =>
  /^R/u.test(file.status ?? "") &&
  (file.deletions ?? 0) > 0 &&
  !movesIntoControl(file) &&
  !file.comesFromSkippedPath &&
  ![file.filename, file.oldFilename ?? ""].some((name) => name.includes(REPLACEMENT_CHARACTER));

/**
 * Takes the edited renames out of the paths whose patch is fetched. A patch of the new name alone
 * misses the removed lines, so their two versions are compared with each other instead. A file that
 * moves into a protected path stays, because it must be shown whole.
 */
export function splitEditedRenames(
  entries: readonly DiffFileInput[],
  pathsToFetch: readonly string[],
): { readonly paths: readonly string[]; readonly renames: readonly EditedRename[] } {
  const oldNames = new Map(
    entries.filter(isEditedRename).map((file) => [file.filename, file.oldFilename]),
  );
  const paths: string[] = [];
  const renames: EditedRename[] = [];
  for (const newName of pathsToFetch) {
    const oldName = oldNames.get(newName);
    if (oldName) renames.push({ oldName, newName });
    else paths.push(newName);
  }
  return { paths, renames };
}
