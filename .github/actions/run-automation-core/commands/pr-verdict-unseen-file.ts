import { touchesProtectedPath, type UnseenFileRecord } from "#automation-core";

import { listPartitions } from "./pr-verdict-artifacts.ts";

/** Files that `skipPaths` on the base branch leaves out are left out on purpose. */
export function unseenProtectedFileReason(
  summary: Readonly<Record<string, unknown>>,
  securitySensitive: boolean,
): string {
  if (!Array.isArray(summary.unseen_files)) {
    return securitySensitive && listPartitions(summary).length > 0
      ? "this run has no list of the files that no reviewer was shown in full"
      : "";
  }
  const unseen: readonly UnseenFileRecord[] = summary.unseen_files;
  const file = unseen.find((entry) => !entry.skipped && touchesProtectedPath([entry]));
  return file ? `no reviewer was shown all of '${file.filename}' (${file.reason})` : "";
}
