/**
 * Fail-closed GitHub boundary parser (Frontend -> Typed IR).
 * Normalizes GitHub CLI/API quirks (`""` reviewDecision -> `null`), isolates owner-approval
 * gates (`Code Review Gate`), and tracks `hadPreviousPassingCi` from prior commit rollups.
 */

import {
  createCheckRunIR,
  createPrSnapshotIR,
  createReviewThreadIR,
} from "../ir/pipeline-ir.mjs";

/** @typedef {import("../types.js").CheckRunIR} CheckRunIR */
/** @typedef {import("../types.js").CheckState} CheckState */
/** @typedef {import("../types.js").MergeableState} MergeableState */
/** @typedef {import("../types.js").PrSnapshotIR} PrSnapshotIR */
/** @typedef {import("../types.js").ReviewDecision} ReviewDecision */
/** @typedef {import("../types.js").ReviewThreadIR} ReviewThreadIR */

export const OWNER_GATE_NAMES = Object.freeze(
  new Set(["Code Review Gate", "Owner Approval Gate"]),
);

const PR_STATES = new Set(["OPEN", "CLOSED", "MERGED"]);
const MERGEABLE_STATES = new Set(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);
const REVIEW_DECISIONS = new Set([
  "APPROVED",
  "REVIEW_REQUIRED",
  "CHANGES_REQUESTED",
]);

export class BoundaryParseError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "BoundaryParseError";
  }
}

/**
 * Parse a raw GitHub check-run/status-context state fail-closed.
 * @param {unknown} rawStatus
 * @param {unknown} rawConclusion
 * @returns {CheckState}
 */
export function normalizeCheckState(rawStatus, rawConclusion) {
  const conclusion =
    typeof rawConclusion === "string" ? rawConclusion.toUpperCase() : "";
  const status = typeof rawStatus === "string" ? rawStatus.toUpperCase() : "";

  if (conclusion === "SUCCESS") return "SUCCESS";
  if (conclusion === "SKIPPED") return "SKIPPED";
  if (conclusion === "NEUTRAL") return "NEUTRAL";
  if (
    conclusion === "FAILURE" ||
    conclusion === "TIMED_OUT" ||
    conclusion === "CANCELLED" ||
    conclusion === "ACTION_REQUIRED" ||
    conclusion === "STARTUP_FAILURE" ||
    conclusion === "STALE"
  ) {
    return "FAILURE";
  }
  if (
    status === "QUEUED" ||
    status === "IN_PROGRESS" ||
    status === "PENDING" ||
    status === "WAITING" ||
    status === "REQUESTED" ||
    status === "EXPECTED"
  ) {
    return "PENDING";
  }
  if (status === "SUCCESS") return "SUCCESS";
  if (status === "FAILURE" || status === "ERROR") return "FAILURE";
  throw new BoundaryParseError(
    `unrecognized check state: status=${String(rawStatus)} conclusion=${String(rawConclusion)}`,
  );
}

/**
 * Parse GitHub `reviewDecision`, normalizing `gh pr view`'s empty-string quirk to `null`.
 * @param {unknown} raw
 * @returns {ReviewDecision}
 */
export function parseReviewDecision(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "string" && REVIEW_DECISIONS.has(raw)) {
    return /** @type {ReviewDecision} */ (raw);
  }
  throw new BoundaryParseError(`invalid reviewDecision: ${String(raw)}`);
}

/**
 * Parse a raw GitHub PR JSON payload into a frozen `PrSnapshotIR`.
 * @param {unknown} raw
 * @returns {PrSnapshotIR}
 */
export function parseGitHubPrSnapshot(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BoundaryParseError("PR payload must be an object");
  }
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (typeof obj.number !== "number" || !Number.isInteger(obj.number)) {
    throw new BoundaryParseError("PR payload missing integer number");
  }
  if (typeof obj.headSha !== "string" || !/^[0-9a-f]{40}$/u.test(obj.headSha)) {
    throw new BoundaryParseError("PR payload missing valid 40-hex headSha");
  }
  if (typeof obj.baseRef !== "string" || obj.baseRef.trim() === "") {
    throw new BoundaryParseError("PR payload missing baseRef");
  }
  if (typeof obj.state !== "string" || !PR_STATES.has(obj.state)) {
    throw new BoundaryParseError(`invalid PR state: ${String(obj.state)}`);
  }
  const mergeableRaw =
    typeof obj.mergeable === "string" ? obj.mergeable.toUpperCase() : "UNKNOWN";
  if (!MERGEABLE_STATES.has(mergeableRaw)) {
    throw new BoundaryParseError(`invalid mergeable state: ${mergeableRaw}`);
  }

  if (typeof obj.isDraft !== "boolean") {
    throw new BoundaryParseError("PR payload missing boolean isDraft");
  }
  if (!Array.isArray(obj.checks)) {
    throw new BoundaryParseError("PR payload missing checks array");
  }
  if (!Array.isArray(obj.reviewThreads)) {
    throw new BoundaryParseError("PR payload missing reviewThreads array");
  }
  const rawChecks = obj.checks;
  /** @type {CheckRunIR[]} */
  const checks = [];
  let ownerGatePending = false;
  for (const item of rawChecks) {
    if (item === null || typeof item !== "object") {
      throw new BoundaryParseError("check entry must be an object");
    }
    const c = /** @type {Record<string, unknown>} */ (item);
    const name =
      typeof c.name === "string"
        ? c.name
        : typeof c.context === "string"
          ? c.context
          : "";
    if (name.trim() === "") {
      throw new BoundaryParseError("check entry missing name/context");
    }
    const state = normalizeCheckState(c.status ?? c.state, c.conclusion);
    const kind = OWNER_GATE_NAMES.has(name) ? "code-review-gate" : "check";
    if (kind === "code-review-gate" && state === "PENDING") {
      ownerGatePending = true;
    }
    checks.push(
      createCheckRunIR(
        typeof c.url === "string"
          ? { name, kind, state, url: c.url }
          : { name, kind, state },
      ),
    );
  }

  const rawThreads = obj.reviewThreads;
  /** @type {ReviewThreadIR[]} */
  const unresolvedThreads = [];
  for (const item of rawThreads) {
    if (item === null || typeof item !== "object") {
      throw new BoundaryParseError("reviewThread entry must be an object");
    }
    const t = /** @type {Record<string, unknown>} */ (item);
    if (typeof t.id !== "string" || t.id.trim() === "") {
      throw new BoundaryParseError("reviewThread entry missing id");
    }
    const resolved = Boolean(t.isResolved ?? t.resolved);
    if (!resolved) {
      unresolvedThreads.push(
        createReviewThreadIR(
          typeof t.path === "string"
            ? {
                id: t.id,
                resolved: false,
                outdated: Boolean(t.isOutdated ?? t.outdated),
                path: t.path,
              }
            : {
                id: t.id,
                resolved: false,
                outdated: Boolean(t.isOutdated ?? t.outdated),
              },
        ),
      );
    }
  }

  const priorRollups = Array.isArray(obj.priorCommitRollups)
    ? obj.priorCommitRollups
    : [];
  const hadPreviousPassingCi =
    obj.hadPreviousPassingCi === true ||
    priorRollups.some(
      (rollup) =>
        typeof rollup === "string" && rollup.toUpperCase() === "SUCCESS",
    );

  return createPrSnapshotIR({
    number: obj.number,
    headSha: obj.headSha,
    baseRef: obj.baseRef,
    state: /** @type {"OPEN" | "CLOSED" | "MERGED"} */ (obj.state),
    isDraft: Boolean(obj.isDraft),
    mergeable: /** @type {MergeableState} */ (mergeableRaw),
    reviewDecision: parseReviewDecision(obj.reviewDecision),
    checks,
    unresolvedThreads,
    hadPreviousPassingCi,
    ownerGatePending,
  });
}
