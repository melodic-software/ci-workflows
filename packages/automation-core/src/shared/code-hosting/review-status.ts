export const REVIEW_STATUS_CONTEXT = "Pull Request Review";
export const REVIEW_STATUS_WRITER = "melodic-automation-lanes[bot]";

const RELEASE_LABEL = "needs-human";

export const REVIEW_STATUS_TEXT = Object.freeze({
  passedInFull: "Review outcome: pass (code and security reviewed)",
  passed: "Review outcome: pass",
  passedWithoutAi: "Review outcome: pass (without an AI review)",
  failed: "Review outcome: fail",
  held: "Waits for a person: see the review",
  heldUntilLabelRemoval: `Waits for a person: see the review, then remove ${RELEASE_LABEL} to release it`,
  asksApproval: "Waits for approval",
});

export interface ReviewStatusRecord {
  readonly context: string;
  readonly description: string | null;
  readonly creator: { readonly login?: string | undefined } | null;
  readonly created_at: string;
  readonly target_url?: string | null | undefined;
}

type Finding =
  | { readonly outcome: "pass"; readonly coverage: "full" | "part" | "none" }
  | { readonly outcome: "fail" }
  | { readonly outcome: "hold" }
  | { readonly outcome: "waiting"; readonly resetsAt?: string };

export type ReviewResult = Finding & {
  readonly releaseOffered: boolean;
  readonly runId: number | undefined;
  readonly writtenAt: string;
};

const RESULTS: ReadonlyMap<string, Finding> = new Map<string, Finding>([
  [REVIEW_STATUS_TEXT.passedInFull, { outcome: "pass", coverage: "full" }],
  [REVIEW_STATUS_TEXT.passed, { outcome: "pass", coverage: "part" }],
  [REVIEW_STATUS_TEXT.passedWithoutAi, { outcome: "pass", coverage: "none" }],
  [REVIEW_STATUS_TEXT.failed, { outcome: "fail" }],
  [REVIEW_STATUS_TEXT.held, { outcome: "hold" }],
  [REVIEW_STATUS_TEXT.heldUntilLabelRemoval, { outcome: "hold" }],
  [REVIEW_STATUS_TEXT.asksApproval, { outcome: "hold" }],
]);
const OFFERS_RELEASE: ReadonlySet<string | null> = new Set([
  REVIEW_STATUS_TEXT.heldUntilLabelRemoval,
  REVIEW_STATUS_TEXT.asksApproval,
]);
const OUTAGE = /AI review is down|^Waits for quota/u;
const RESET = /\buntil (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/u;
const RUN = /\/actions\/runs\/(\d+)/u;

function parseText(text: string): Finding | undefined {
  if (!OUTAGE.test(text)) return RESULTS.get(text);
  const resetsAt = RESET.exec(text)?.[1];
  return { outcome: "waiting", ...(resetsAt !== undefined && { resetsAt }) };
}

export function readReviewResult(
  statuses: readonly ReviewStatusRecord[],
): ReviewResult | undefined {
  const results = statuses
    .filter(
      ({ context, creator }) =>
        context === REVIEW_STATUS_CONTEXT && creator?.login === REVIEW_STATUS_WRITER,
    )
    .flatMap((status) => {
      const finding = parseText(status.description ?? "");
      return finding ? [{ finding, status }] : [];
    });
  const [newest] = results;
  if (newest === undefined) return undefined;
  const { finding, status } = newest;
  const hold = results.find((result) => result.finding.outcome === "hold");
  const runId = RUN.exec(status.target_url ?? "")?.[1];
  return {
    ...finding,
    releaseOffered:
      finding.outcome !== "waiting" &&
      hold !== undefined &&
      OFFERS_RELEASE.has(hold.status.description),
    runId: runId === undefined ? undefined : Number(runId),
    writtenAt: status.created_at,
  };
}
