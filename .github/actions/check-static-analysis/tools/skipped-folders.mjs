import fs from "node:fs";

import { requireInStandardsIfSet } from "./standards-config.mjs";

export const SKIPPED_FOLDERS = "components/lefthook/lib/static-analysis-skipped-folders.json";

export function readSkippedFolders(standardsDir) {
  const file = requireInStandardsIfSet("skipped-folders", standardsDir, SKIPPED_FOLDERS);
  return file ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
}
