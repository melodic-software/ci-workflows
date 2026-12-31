import { SKIP_REASONS } from "#automation-core/work-tracking";

import { readBotCommentsOnOrder } from "../actions/publish-work-result/park-issue.mjs";
import {
  buildRunUrl,
  buildStoppedOrderComment,
  isOrderReportedStopped,
} from "../actions/publish-work-result/work-status.mjs";

/** Says once per order on the issue why it is stopped. Returns whether it is. */
export async function reportSkippedOrder({ github, context, core, issueNumber, code }) {
  const reason = SKIP_REASONS[code];
  if (reason.kind === "waits") return false;
  try {
    const botComments = await readBotCommentsOnOrder({ github, context, core, issueNumber });
    if (!isOrderReportedStopped(botComments, code)) {
      const body = buildStoppedOrderComment({ code, ...reason, runUrl: buildRunUrl(context) });
      await github.rest.issues.createComment({ ...context.repo, issue_number: issueNumber, body });
    }
  } catch (error) {
    core?.warning?.(
      `Could not say on issue #${issueNumber} why it does not start: ${error?.message || error}`,
    );
  }
  return true;
}
