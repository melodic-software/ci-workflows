/**
 * Raw GitHub pull request check/rollup normalization before delegating to
 * `@melodic-software/automation-core`'s `parseGitHubPrSnapshot`.
 * Zero Node builtins, zero I/O.
 */

export const OWNER_GATE_NAMES: ReadonlySet<string> = new Set([
  "Code Review Gate",
  "Owner Approval Gate",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolve a raw GitHub check run's `{ status, conclusion, state }` to canonical `CheckState`.
 */
export function normalizeRawPrCheckState(
  rawStatus: unknown,
  rawConclusion: unknown,
): "SUCCESS" | "SKIPPED" | "NEUTRAL" | "PENDING" | "FAILURE" {
  const conclusion =
    typeof rawConclusion === "string" ? rawConclusion.trim().toUpperCase() : "";
  const status =
    typeof rawStatus === "string" ? rawStatus.trim().toUpperCase() : "";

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
  return "FAILURE";
}

/**
 * Prepare a raw GitHub PR payload for `parseGitHubPrSnapshot` so owner approval gates,
 * pending check states (`WAITING`/`REQUESTED`), and `priorCommitRollups` are preserved.
 */
export function prepareRawPrSnapshotPayload(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const rawChecks = Array.isArray(raw.checks) ? raw.checks : [];
  let derivedOwnerGatePending = false;
  const normalizedChecks = rawChecks.map((entry) => {
    if (!isRecord(entry)) return entry;
    const name =
      typeof entry.name === "string"
        ? entry.name
        : typeof entry.context === "string"
          ? entry.context
          : "";
    const kind =
      entry.kind === "code-review-gate" || OWNER_GATE_NAMES.has(name)
        ? "code-review-gate"
        : "check";
    const state = normalizeRawPrCheckState(
      entry.status ?? entry.state,
      entry.conclusion,
    );
    if (kind === "code-review-gate" && state === "PENDING") {
      derivedOwnerGatePending = true;
    }
    return {
      ...entry,
      name,
      kind,
      state,
    };
  });

  const priorRollups = Array.isArray(raw.priorCommitRollups)
    ? raw.priorCommitRollups
    : [];
  const hadPreviousPassingCi =
    (typeof raw.hadPreviousPassingCi === "boolean" &&
      raw.hadPreviousPassingCi) ||
    priorRollups.some(
      (item) =>
        typeof item === "string" && item.trim().toUpperCase() === "SUCCESS",
    );
  const ownerGatePending =
    typeof raw.ownerGatePending === "boolean"
      ? raw.ownerGatePending
      : derivedOwnerGatePending;

  return {
    ...raw,
    checks: normalizedChecks,
    hadPreviousPassingCi,
    ownerGatePending,
  };
}
