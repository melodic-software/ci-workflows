import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export type MergeQueueState =
  "manual-review" | "direct-merged" | "async-auto-merge" | "auto-merge-unarmed";

export function classifySyncQueueState(
  env: NodeJS.ProcessEnv,
): MergeQueueState {
  if (env.AUTOMERGE !== "true") {
    return "manual-review";
  }
  if ((env.MERGED || "false") === "true") {
    return "direct-merged";
  }
  if (env.ARMED === "true") {
    return "async-auto-merge";
  }
  return "auto-merge-unarmed";
}

export function recordSyncHandoff(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const queueState = classifySyncQueueState(env);
  const prNumber = env.PR_NUMBER ?? "";
  const prUrl = env.PR_URL ?? "";
  const operation = env.OPERATION ?? "";
  const target = env.TARGET ?? "";

  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      env.GITHUB_OUTPUT,
      `pr-number=${prNumber}\npr-url=${prUrl}\noperation=${operation}\nmerge-queue-state=${queueState}\n`,
    );
  }
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `Non-blocking sync handoff for ${target}: PR #${prNumber} (${prUrl}, operation: ${operation}, merge-queue state: ${queueState}).\n`,
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = recordSyncHandoff();
}
