import { execFileSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { writeGithubOutputs } from "#automation-core/runtime";

import { createGhClient } from "../../_review-verdict/gh-client.mjs";
import { parseOptions, verifyReviewVerdict } from "../../_review-verdict/verify-verdict.mjs";
import { createRequest } from "../../resolve-pr-review-trigger/resolve.mjs";
import { verifyQueuedReviews } from "./queued-reviews.mjs";

export * from "../../_review-verdict/verify-verdict.mjs";

const STANDARDS_CHECKOUT_SCRIPT = fileURLToPath(
  new URL("../../download-standards/checkout.sh", import.meta.url),
);

const createQueueReaders = (env) => ({
  request: createRequest({
    apiUrl: env.GITHUB_API_URL || "https://api.github.com",
    token: env.GH_TOKEN,
  }),
  checkOutStandards: () =>
    execFileSync("bash", [STANDARDS_CHECKOUT_SCRIPT], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }).trim(),
});

export async function main(
  env = process.env,
  gh = createGhClient(),
  queueReaders = createQueueReaders(env),
) {
  try {
    const options = parseOptions(env.OPTIONS_JSON ?? "{}", env);
    const eventName = env.EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? "pull_request";
    const result = options.startsAfterChecks
      ? await verifyQueuedReviews({ gh, options, eventName, ...queueReaders })
      : verifyReviewVerdict({
          gh,
          eventName,
          prNumber: env.PR_NUMBER ?? "",
          headSha: env.HEAD_SHA ?? "",
          options,
        });
    writeGithubOutputs(
      {
        verdict: result.verdict,
        provenance: result.provenance,
        "run-url": result.runUrl,
      },
      env.GITHUB_OUTPUT ?? "",
    );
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
  process.exit(await main());
}
