import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Append rendered Markdown summary text to GITHUB_STEP_SUMMARY (or an explicit path).
 * Kept in shared/runtime so shared/presentation remains strictly zero-I/O.
 */
export async function writeStepSummary(
  markdown: string,
  summaryPath = process.env.GITHUB_STEP_SUMMARY,
): Promise<{ readonly written: boolean; readonly path?: string }> {
  if (summaryPath === undefined || summaryPath.trim().length === 0) {
    return { written: false };
  }
  const normalized = markdown.endsWith("\n") ? markdown : `${markdown}\n`;
  await mkdir(dirname(summaryPath), { recursive: true });
  await appendFile(summaryPath, normalized, "utf8");
  return { written: true, path: summaryPath };
}
