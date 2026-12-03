/**
 * Typed IR constructors for pull-request snapshots, checks, and review threads.
 */

/** @typedef {import("../types.js").CheckRunIR} CheckRunIR */
/** @typedef {import("../types.js").PrSnapshotIR} PrSnapshotIR */
/** @typedef {import("../types.js").ReviewThreadIR} ReviewThreadIR */

const SHA_PATTERN = /^[0-9a-f]{40}$/u;

/**
 * Create a frozen CheckRunIR node.
 * @param {CheckRunIR} check
 * @returns {CheckRunIR}
 */
export function createCheckRunIR(check) {
  if (typeof check.name !== "string" || check.name.trim() === "") {
    throw new TypeError("CheckRunIR requires a non-empty name");
  }
  return Object.freeze(
    check.url === undefined
      ? { name: check.name, kind: check.kind, state: check.state }
      : {
          name: check.name,
          kind: check.kind,
          state: check.state,
          url: check.url,
        },
  );
}

/**
 * Create a frozen ReviewThreadIR node.
 * @param {ReviewThreadIR} thread
 * @returns {ReviewThreadIR}
 */
export function createReviewThreadIR(thread) {
  if (typeof thread.id !== "string" || thread.id.trim() === "") {
    throw new TypeError("ReviewThreadIR requires a non-empty id");
  }
  return Object.freeze(
    thread.path === undefined
      ? {
          id: thread.id,
          resolved: Boolean(thread.resolved),
          outdated: Boolean(thread.outdated),
        }
      : {
          id: thread.id,
          resolved: Boolean(thread.resolved),
          outdated: Boolean(thread.outdated),
          path: thread.path,
        },
  );
}

/**
 * Create a frozen PrSnapshotIR node.
 * @param {PrSnapshotIR} snapshot
 * @returns {PrSnapshotIR}
 */
export function createPrSnapshotIR(snapshot) {
  if (!Number.isInteger(snapshot.number) || snapshot.number < 1) {
    throw new TypeError("PrSnapshotIR.number must be a positive integer");
  }
  if (!SHA_PATTERN.test(snapshot.headSha)) {
    throw new TypeError("PrSnapshotIR.headSha must be a 40-hex SHA");
  }
  return Object.freeze({
    number: snapshot.number,
    headSha: snapshot.headSha,
    baseRef: snapshot.baseRef,
    state: snapshot.state,
    isDraft: Boolean(snapshot.isDraft),
    mergeable: snapshot.mergeable,
    reviewDecision: snapshot.reviewDecision,
    checks: Object.freeze(snapshot.checks.map(createCheckRunIR)),
    unresolvedThreads: Object.freeze(
      snapshot.unresolvedThreads.map(createReviewThreadIR),
    ),
    hadPreviousPassingCi: Boolean(snapshot.hadPreviousPassingCi),
    ownerGatePending: Boolean(snapshot.ownerGatePending),
  });
}
