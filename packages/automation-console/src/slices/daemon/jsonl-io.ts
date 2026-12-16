/**
 * JSONL file reader for `slices/daemon`.
 */

import { readFile } from "node:fs/promises";

/** Read non-empty JSONL lines from disk, skipping blank lines cleanly. */
export async function readJsonlRecords<T = unknown>(
  filePath: string,
): Promise<readonly T[]> {
  try {
    const content = await readFile(filePath, "utf8");
    return content
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as T);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      (error as { readonly code?: unknown }).code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
}
