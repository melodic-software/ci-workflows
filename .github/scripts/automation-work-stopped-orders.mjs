import { asWorkItemId } from "#automation-core/types";
import { SKIP_REASONS } from "#automation-core/work-tracking";

import { readBotCommentsOnOrder } from "../actions/publish-work-result/park-issue.mjs";
import {
  buildRunUrl,
  buildStoppedOrderComment,
  isOrderReportedStopped,
} from "../actions/publish-work-result/work-status.mjs";

async function reportSkippedOrder({ github, context, core, issueNumber, code }) {
  const reason = SKIP_REASONS[code];
  if (reason.kind === "waits") return false;
  try {
    const botComments = await readBotCommentsOnOrder({ github, context, core, issueNumber });
    if (!isOrderReportedStopped(botComments, code)) {
      const runUrl = buildRunUrl(context);
      const body = buildStoppedOrderComment({ code, ...reason, runUrl });
      await github.rest.issues.createComment({ ...context.repo, issue_number: issueNumber, body });
    }
  } catch (error) {
    core?.warning?.(
      `Could not say on issue #${issueNumber} why it does not start: ${error?.message || error}`,
    );
  }
  return true;
}

export async function skipOrder({ stoppedOrders, claimedIds, ...order }, issueNumber, code) {
  const isClaimed = claimedIds.has(asWorkItemId(String(issueNumber)));
  if (!isClaimed && (await reportSkippedOrder({ ...order, issueNumber, code }))) {
    stoppedOrders.push(`#${issueNumber} (${code})`);
  }
  return [];
}

export const describeStoppedOrders = (stoppedOrders) =>
  stoppedOrders.length === 0
    ? ""
    : `Not started until somebody changes something: ${stoppedOrders.join(", ")}. The comment on each issue names the next step; the job Select Work Slot warns when it could not write one.`;
