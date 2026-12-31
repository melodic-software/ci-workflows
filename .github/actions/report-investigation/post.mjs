import fs from "node:fs";
import process from "node:process";

import { buildRunUrl } from "../publish-work-result/work-status.mjs";

const LABEL = "run:investigate";
const REFUSED =
  "The secret scan did not accept the text of the answers. The job `Publish` of the run shows the reason. Start a new run: the same answers would be refused again.";
const NOT_PUBLISHED =
  "The run stopped before it published the answers. The job `Publish` of the run shows the step that failed. When the cause is gone, re-run the failed jobs.";

export async function postReport({ github, context, core, env = process.env }) {
  const issue = { ...context.repo, issue_number: Number(env.ISSUE_NUMBER) };
  const isPublished = env.IS_PUBLISHED === "true";
  const reason = env.REASON || (env.SCAN_OUTCOME === "failure" ? REFUSED : NOT_PUBLISHED);
  const body = isPublished
    ? fs.readFileSync(env.COMMENT_FILE, "utf8")
    : `### Investigation failed\n\n${reason}\n\n[Run](${buildRunUrl(context)})\n`;
  if (isPublished && env.NEEDS_PERSON === "true") {
    await github.rest.issues.addAssignees({ ...issue, assignees: [context.actor] });
  }
  try {
    await github.rest.issues.removeLabel({ ...issue, name: LABEL });
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  // Why: as the last call, it is not repeated when a re-run follows a failure above.
  await github.rest.issues.createComment({ ...issue, body });
  if (!isPublished) core.setFailed(reason);
}
