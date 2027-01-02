import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { planReviewAnswers } from "#automation-core/capabilities/pull-request-unblocking";

import { replyToThreads } from "./automation-unblock-threads.mjs";

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

export async function answerSubmittedReview({ github, core, env = process.env }) {
  const { submittedReview } = readJson(env.UNBLOCK_CONTEXT_FILE);
  const replies = planReviewAnswers(submittedReview.threads, {
    status: env.UNBLOCK_STATUS,
    hasPatch: env.PATCH_NAME !== "",
    pushedSha: env.PUSHED === "true" ? env.NEW_HEAD_SHA : "",
    headSha: env.OLD_HEAD_SHA,
    output: env.ARTIFACT_NAME ? readJson(path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME)) : {},
  });
  await replyToThreads({ github, core, replies });
}
