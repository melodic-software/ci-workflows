/**
 * Pure pull-request auto-merge state snapshotting, re-arm planning, and
 * fault-tolerant post-push re-arm execution over an injected GraphQL port.
 * Zero Node builtins, zero direct I/O.
 */

import type { PullRequestMergeMethod } from "#shared/kernel/index.ts";

export interface PrAutoMergeState {
  readonly pullRequestId: string;
  readonly isInMergeQueue: boolean;
  readonly autoMergeEnabled: boolean;
  readonly mergeMethod?: PullRequestMergeMethod | undefined;
}

export type AutoMergeRearmPlan =
  | {
      readonly shouldRearm: false;
      readonly reason: string;
    }
  | {
      readonly shouldRearm: true;
      readonly pullRequestId: string;
      readonly mergeMethod: PullRequestMergeMethod;
      readonly expectedHeadOid: string;
    };

export interface AutoMergeRearmInput {
  readonly pullRequestId: string;
  readonly mergeMethod: PullRequestMergeMethod;
  readonly expectedHeadOid: string;
}

export interface AutoMergeRearmPort {
  enableAutoMerge(input: AutoMergeRearmInput): Promise<{
    readonly enabledAt?: string | undefined;
    readonly mergeMethod?: string | undefined;
  }>;
}

export type AutoMergeRearmResult =
  | {
      readonly outcome: "skipped";
      readonly reason: string;
    }
  | {
      readonly outcome: "rearmed";
      readonly pullRequestId: string;
      readonly mergeMethod: PullRequestMergeMethod;
      readonly expectedHeadOid: string;
    }
  | {
      readonly outcome: "failed";
      readonly pullRequestId: string;
      readonly mergeMethod: PullRequestMergeMethod;
      readonly expectedHeadOid: string;
      readonly warning: string;
    };

export interface PlanAutoMergeRearmInput {
  readonly state: PrAutoMergeState;
  readonly newHeadOid: string;
}

export interface ExecuteAutoMergeRearmInput {
  readonly state: PrAutoMergeState;
  readonly newHeadOid: string;
  readonly port: AutoMergeRearmPort;
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/iu;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a raw GitHub `PullRequestMergeMethod` enum string (`SQUASH`,
 * `MERGE`, `REBASE`), returning `undefined` for empty or unsupported values.
 */
export function normalizePullRequestMergeMethod(
  raw: unknown,
): PullRequestMergeMethod | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const normalized = raw.trim().toUpperCase();
  if (
    normalized === "SQUASH" ||
    normalized === "MERGE" ||
    normalized === "REBASE"
  ) {
    return normalized;
  }
  return undefined;
}

function readPullRequestId(raw: Readonly<Record<string, unknown>>): string {
  for (const key of ["pullRequestId", "prNodeId", "id"] as const) {
    const val = raw[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val.trim();
    }
  }
  return "";
}

/**
 * Snapshot merge-queue membership and auto-merge configuration from either a
 * GraphQL `pullRequest` object (`id`, `isInMergeQueue`, `autoMergeRequest`)
 * or a normalized unblock evaluation payload (`prNodeId`, `isInMergeQueue`,
 * `autoMergeRequest`).
 */
export function snapshotPrAutoMergeState(raw: unknown): PrAutoMergeState {
  if (!isRecord(raw)) {
    return {
      pullRequestId: "",
      isInMergeQueue: false,
      autoMergeEnabled: false,
    };
  }
  const pullRequestId = readPullRequestId(raw);
  const isInMergeQueue = Boolean(raw.isInMergeQueue);
  const rawAutoMerge = raw.autoMergeRequest;
  const objectEnabled =
    isRecord(rawAutoMerge) &&
    (typeof rawAutoMerge.enabled !== "boolean" || rawAutoMerge.enabled);
  const flagEnabled =
    typeof raw.autoMergeEnabled === "boolean" && raw.autoMergeEnabled;
  if (!objectEnabled && !flagEnabled) {
    return { pullRequestId, isInMergeQueue, autoMergeEnabled: false };
  }
  const rawMethod = isRecord(rawAutoMerge)
    ? rawAutoMerge.mergeMethod
    : (raw.mergeMethod ?? raw.autoMergeMethod);
  const mergeMethod = normalizePullRequestMergeMethod(rawMethod);
  return {
    pullRequestId,
    isInMergeQueue,
    autoMergeEnabled: true,
    ...(mergeMethod === undefined ? {} : { mergeMethod }),
  };
}

/**
 * Decide whether `enablePullRequestAutoMerge` should be re-armed after a
 * successful unblock push, preserving the exact prior `mergeMethod` and
 * binding to the newly pushed 40-hex head commit OID.
 */
export function planAutoMergeRearm(
  input: PlanAutoMergeRearmInput,
): AutoMergeRearmPlan {
  if (input.state.isInMergeQueue) {
    return {
      shouldRearm: false,
      reason: "PR is already in the merge queue",
    };
  }
  if (!input.state.autoMergeEnabled) {
    return {
      shouldRearm: false,
      reason: "Auto-merge was not enabled prior to push",
    };
  }
  const pullRequestId = input.state.pullRequestId.trim();
  if (pullRequestId === "") {
    return {
      shouldRearm: false,
      reason: "Missing pull request GraphQL node ID for auto-merge re-arm",
    };
  }
  const mergeMethod = normalizePullRequestMergeMethod(input.state.mergeMethod);
  if (mergeMethod === undefined) {
    return {
      shouldRearm: false,
      reason: "Missing valid prior auto-merge mergeMethod",
    };
  }
  const expectedHeadOid = input.newHeadOid.trim().toLowerCase();
  if (!FULL_SHA_RE.test(expectedHeadOid)) {
    return {
      shouldRearm: false,
      reason: "Missing valid 40-hex new head commit OID for auto-merge re-arm",
    };
  }
  return {
    shouldRearm: true,
    pullRequestId,
    mergeMethod,
    expectedHeadOid,
  };
}

/**
 * Execute post-push auto-merge re-arm through the injected GraphQL port.
 * Never throws: re-arm failures are captured as structured warnings so a
 * successfully pushed remediation commit is never discarded or failed.
 */
export async function rearmAutoMergeAfterPush(
  input: ExecuteAutoMergeRearmInput,
): Promise<AutoMergeRearmResult> {
  const plan = planAutoMergeRearm({
    state: input.state,
    newHeadOid: input.newHeadOid,
  });
  if (!plan.shouldRearm) {
    return { outcome: "skipped", reason: plan.reason };
  }
  try {
    await input.port.enableAutoMerge({
      pullRequestId: plan.pullRequestId,
      mergeMethod: plan.mergeMethod,
      expectedHeadOid: plan.expectedHeadOid,
    });
    return {
      outcome: "rearmed",
      pullRequestId: plan.pullRequestId,
      mergeMethod: plan.mergeMethod,
      expectedHeadOid: plan.expectedHeadOid,
    };
  } catch (error) {
    const detail =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : String(error);
    return {
      outcome: "failed",
      pullRequestId: plan.pullRequestId,
      mergeMethod: plan.mergeMethod,
      expectedHeadOid: plan.expectedHeadOid,
      warning:
        detail.trim() || "Unknown error enabling pull request auto-merge",
    };
  }
}
