import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Append one serialized JSON object line to an NDJSON/JSONL log file. */
export async function appendJsonlRecord(
  filePath: string,
  record: unknown,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

/** Read non-empty JSONL lines from disk, skipping blank lines cleanly. */
export async function readJsonlRecords<T = unknown>(
  filePath: string,
): Promise<readonly T[]> {
  try {
    const content = await readFile(filePath, "utf8");
    return content
      .split(/\r?\n/)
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
