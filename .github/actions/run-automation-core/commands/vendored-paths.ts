import { execFileSync } from "node:child_process";

import type { CombinedDiffFile } from "#automation-core";

const VENDORED_ATTRIBUTES = ["linguist-vendored", "linguist-generated"];
const MARKED = new Set(["set", "true"]);
const NOTHING_MARKED: readonly string[] = [];
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

function readAttributes(checkout: string, paths: readonly string[]): readonly string[] {
  try {
    return execFileSync("git", ["check-attr", "-z", "--stdin", ...VENDORED_ATTRIBUTES], {
      cwd: checkout,
      input: paths.map((name) => `${name}\0`).join(""),
      maxBuffer: MAX_OUTPUT_BYTES,
      timeout: GIT_TIMEOUT_MS,
      stdio: ["pipe", "pipe", "ignore"],
      encoding: "utf8",
    }).split("\0");
  } catch {
    return NOTHING_MARKED;
  }
}

export function markVendoredFiles(
  files: readonly CombinedDiffFile[],
  baseBranchCheckout: string,
): readonly CombinedDiffFile[] {
  const pathAttributeValue = readAttributes(
    baseBranchCheckout,
    files.map((file) => file.filename),
  );
  const marked = new Set(
    pathAttributeValue.filter(
      (_, index) => index % 3 === 0 && MARKED.has(pathAttributeValue[index + 2] ?? ""),
    ),
  );
  return files.map((file) => ({ ...file, isMarkedVendored: marked.has(file.filename) }));
}
