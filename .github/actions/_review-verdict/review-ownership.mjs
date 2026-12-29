// @ts-check
import gate from "../automerge-dependabot/gate.cjs";

/** @import { DispatchCandidate, PossibleReview } from "./types.ts" */
/** @import { WorkflowRun } from "../check-trusted-trigger/types.ts" */

const RECORD_NAME = /^automation-[a-z-]+-(\d+)-/u;
const ENDS_WITHOUT_REVIEW = new Set(["success", "skipped", "cancelled"]);

/** @param {WorkflowRun} run */
function numberInTitle({ event, display_title: title = "" }) {
  const isByHand =
    event === "workflow_dispatch" && title.startsWith(gate.PULL_REQUEST_REVIEW_TITLE);
  return isByHand ? Number(title.slice(gate.PULL_REQUEST_REVIEW_TITLE.length)) : Number.NaN;
}

/** @param {PossibleReview} params */
export function mayReview({ run, artifacts, prNumber, exempt }) {
  const recorded = artifacts.flatMap(({ name }) => RECORD_NAME.exec(name)?.[1] ?? []).map(Number);
  if (exempt || recorded.length > 0) return recorded.includes(prNumber);
  const titled = numberInTitle(run);
  if (Number.isInteger(titled) && titled !== prNumber) return false;
  if (run.status !== "completed") return true;
  const isOwn = run.event === "workflow_run" || titled === prNumber;
  return isOwn && !ENDS_WITHOUT_REVIEW.has(String(run.conclusion));
}

/**
 * A tag with the name of the branch also shows that name as the run's `head_branch`.
 * @param {Pick<DispatchCandidate, "gh" | "options" | "run">} params
 */
export function assertRanFromBaseBranch({ gh, options, run }) {
  const repo = `repos/${options.repository}`;
  const branch = options.baseRef || "main";
  const tip = gh.rest(`${repo}/git/ref/heads/${branch}`).object?.sha;
  const { status } = gh.rest(`${repo}/compare/${tip}...${run.head_sha}?per_page=1`);
  if (status !== "identical" && status !== "behind") {
    throw new Error(
      `review run (${run.html_url ?? run.id}) used a workflow file that is not on ${branch}`,
    );
  }
}
