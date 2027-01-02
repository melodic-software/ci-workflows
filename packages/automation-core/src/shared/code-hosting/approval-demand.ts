import {
  formatStickyMarker,
  formatStickyMarkerMeta,
  readStickyMarker,
} from "#shared/presentation/index.ts";

import { isTrustedAutomationBotComment } from "./github-bots.ts";

const DEMAND_MARKER = "approval-demand";

/** Why a person must approve a pull request. Each sentence also fits into a commit status. */
export const APPROVAL_DEMANDS = Object.freeze({
  "repair-agent": "The repair agent needs the decision of a person.",
  "outside-text":
    "The agent used text from outside or by a person without write access, or its task asks for approval.",
  "outside-actor": "Somebody without write access was active on this pull request.",
  "changed-comment":
    "Somebody who is not a trusted person changed or deleted a comment of the automation.",
} as const);

export type ApprovalDemandSource = keyof typeof APPROVAL_DEMANDS;

export interface ApprovalDemand {
  readonly source: ApprovalDemandSource;
  readonly reason: string;
  readonly createdAt: string;
}

const isSource = (value: string | undefined): value is ApprovalDemandSource =>
  value !== undefined && Object.hasOwn(APPROVAL_DEMANDS, value);

/** The comment on a pull request that keeps its review status pending until a trusted person approves. */
export function formatApprovalDemand(source: ApprovalDemandSource, environment: string): string {
  return [
    formatStickyMarker(DEMAND_MARKER),
    formatStickyMarkerMeta(DEMAND_MARKER, { source }),
    `**A person must approve this pull request.** ${APPROVAL_DEMANDS[source]}`,
    "",
    `The status \`Pull Request Review\` stays pending until a trusted person approves the newest commit in the environment \`${environment}\`. The review run asks for it after the review. If no request waits, start \`On Pull Request Review\` by hand for this pull request.`,
  ].join("\n");
}

export const isApprovalDemand = (body: string): boolean =>
  readStickyMarker(body, DEMAND_MARKER).found;

/** The newest demand that the automation itself wrote. */
export function findApprovalDemand(comments: readonly unknown[]): ApprovalDemand | undefined {
  let newest: ApprovalDemand | undefined;
  for (const comment of comments) {
    if (!isTrustedAutomationBotComment(comment)) continue;
    const { body, created_at } = comment as {
      readonly body?: string | null;
      readonly created_at?: string;
    };
    const marker = readStickyMarker(body ?? "", DEMAND_MARKER);
    if (!marker.found) continue;
    const source = isSource(marker.meta.source) ? marker.meta.source : "changed-comment";
    const createdAt = created_at ?? "";
    if (newest === undefined || createdAt >= newest.createdAt) {
      newest = { source, reason: APPROVAL_DEMANDS[source], createdAt };
    }
  }
  return newest;
}
