import { isPlainObject, type PullRequestMergeMethod, SHA_PATTERN } from "#shared/kernel/index.ts";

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

export function normalizePullRequestMergeMethod(raw: unknown): PullRequestMergeMethod | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const normalized = raw.trim().toUpperCase();
  if (normalized === "SQUASH" || normalized === "MERGE" || normalized === "REBASE") {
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

export function snapshotPrAutoMergeState(raw: unknown): PrAutoMergeState {
  if (!isPlainObject(raw)) {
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
    isPlainObject(rawAutoMerge) &&
    (typeof rawAutoMerge.enabled !== "boolean" || rawAutoMerge.enabled);
  const flagEnabled = typeof raw.autoMergeEnabled === "boolean" && raw.autoMergeEnabled;
  if (!objectEnabled && !flagEnabled) {
    return { pullRequestId, isInMergeQueue, autoMergeEnabled: false };
  }
  const rawMethod = isPlainObject(rawAutoMerge)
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

export function planAutoMergeRearm(input: PlanAutoMergeRearmInput): AutoMergeRearmPlan {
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
  if (!SHA_PATTERN.test(expectedHeadOid)) {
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
  const request: AutoMergeRearmInput = {
    pullRequestId: plan.pullRequestId,
    mergeMethod: plan.mergeMethod,
    expectedHeadOid: plan.expectedHeadOid,
  };
  try {
    await input.port.enableAutoMerge(request);
    return {
      outcome: "rearmed",
      ...request,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      outcome: "failed",
      ...request,
      warning: detail.trim() || "Unknown error enabling pull request auto-merge",
    };
  }
}
