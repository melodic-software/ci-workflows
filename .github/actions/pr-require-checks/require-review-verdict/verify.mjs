import { appendFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { createGhClient } from "../../_review-verdict/gh-client.mjs";
import { parseOptions, verifyReviewVerdict } from "../../_review-verdict/verify-verdict.mjs";

export * from "../../_review-verdict/verify-verdict.mjs";

function writeOutputs(result, outputPath) {
  if (!outputPath) return;
  appendFileSync(
    outputPath,
    `verdict=${result.verdict}\nprovenance=${result.provenance}\nrun-url=${result.runUrl}\n`,
  );
}

export function main(env = process.env, gh = createGhClient()) {
  try {
    const options = parseOptions(env.OPTIONS_JSON ?? "{}", env);
    const result = verifyReviewVerdict({
      gh,
      eventName: env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? "pull_request",
      prNumber: env.PR_NUMBER ?? "",
      headSha: env.HEAD_SHA ?? "",
      options,
    });
    writeOutputs(result, env.GITHUB_OUTPUT ?? "");
    process.stdout.write(
      result.notice
        ? `::notice::${result.notice}\n`
        : `Verified review verdict: ${result.verdict} (${result.provenance})\n`,
    );
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`::error::${msg}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
