import fs from "node:fs";
import process from "node:process";

import { buildRunUrl } from "../publish-work-result/work-status.mjs";

const LABEL = "run:investigate";
const NOT_PUBLISHED =
  "The answers exist, but they were not published: the secret scan or the upload of the evidence failed. The job `Publish` of the run shows why. After the cause is gone, re-run the failed jobs. The agent does not work again.";

export async function postReport({ github, context, core, env = process.env }) {
  const issue = { ...context.repo, issue_number: Number(env.ISSUE_NUMBER) };
  const isPublished = env.IS_PUBLISHED === "true";
  const reason = isPublished ? "" : env.REASON || NOT_PUBLISHED;
  const body = isPublished
    ? fs.readFileSync(env.COMMENT_FILE, "utf8")
    : `### Investigation failed\n\n${reason}\n\n[Run](${buildRunUrl(context)})\n`;
  await github.rest.issues.createComment({ ...issue, body });
  if (isPublished && env.NEEDS_PERSON === "true") {
    await github.rest.issues.addAssignees({ ...issue, assignees: [context.actor] });
  }
  try {
    await github.rest.issues.removeLabel({ ...issue, name: LABEL });
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (!isPublished) core.setFailed(reason);
}
