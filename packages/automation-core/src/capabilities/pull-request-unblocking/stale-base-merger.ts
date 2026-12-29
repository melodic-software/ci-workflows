import { SHA_PATTERN } from "#shared/kernel/index.ts";

export type StaleBaseSyncMode = "merge" | "none";
export type ConflictAction = "escalate" | "resolve";

export interface StaleBaseSyncPlanInput {
  readonly syncMode: StaleBaseSyncMode;
  readonly conflictAction: ConflictAction;
  readonly headRef: string;
  readonly baseRef: string;
  readonly mergeGroupBaseSha?: string | undefined;
  readonly isCrossRepository?: boolean | undefined;
  readonly isInMergeQueue?: boolean | undefined;
  readonly prNumber?: number | undefined;
  readonly hasAgentWork?: boolean | undefined;
}

export type StaleBaseSyncPlan =
  | {
      readonly shouldMerge: false;
      readonly reason: string;
    }
  | {
      readonly shouldMerge: true;
      readonly targetBranch: string;
      readonly sourceRef: string;
      readonly commitMessage: string;
      readonly conflictAction: ConflictAction;
      readonly hasAgentWork: boolean;
    };

export interface BranchMergeRequest {
  readonly owner: string;
  readonly repo: string;
  readonly base: string;
  readonly head: string;
  readonly commitMessage: string;
}

export interface BranchMergeHttpResponse {
  readonly status: number;
  readonly commitSha?: string | undefined;
  readonly message?: string | undefined;
}

export interface BranchMergePort {
  mergeBranch(request: BranchMergeRequest): Promise<BranchMergeHttpResponse>;
}

export type StaleBaseMergeResult =
  | { readonly outcome: "merged"; readonly commitSha: string }
  | { readonly outcome: "already-current" }
  | { readonly outcome: "conflict"; readonly message: string };

export type StaleBaseActionVerdict =
  | { readonly action: "exit-synced"; readonly commitSha: string }
  | { readonly action: "proceed-to-agent"; readonly reason: string }
  | { readonly action: "exit-no-work"; readonly reason: string }
  | { readonly action: "escalate-conflict"; readonly message: string };

export interface ExecuteStaleBaseMergeInput {
  readonly plan: Extract<StaleBaseSyncPlan, { readonly shouldMerge: true }>;
  readonly owner: string;
  readonly repo: string;
  readonly port: BranchMergePort;
}

export interface ExecuteStaleBaseMergeOutput {
  readonly result: StaleBaseMergeResult;
  readonly verdict: StaleBaseActionVerdict;
}

export interface OctokitReposMergeClient {
  merge(params: {
    readonly owner: string;
    readonly repo: string;
    readonly base: string;
    readonly head: string;
    readonly commit_message?: string;
  }): Promise<{
    readonly status?: number | undefined;
    readonly data?:
      | {
          readonly sha?: string | undefined;
          readonly message?: string | undefined;
        }
      | undefined;
  }>;
}

export class StaleBaseMergeError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "StaleBaseMergeError";
    this.status = status;
  }
}

export function resolveStaleBaseSyncMode(
  raw: string | undefined,
  triggerEvent?: string | undefined,
): StaleBaseSyncMode {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "") {
    return (triggerEvent ?? "").trim().toLowerCase() === "merge_group" ? "merge" : "none";
  }
  if (normalized === "merge" || normalized === "none") {
    return normalized;
  }
  throw new RangeError(`Unsupported stale-base-sync value "${raw}": expected "merge" or "none"`);
}

export function resolveConflictAction(raw: string | undefined): ConflictAction {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "") {
    return "escalate";
  }
  if (normalized === "escalate" || normalized === "resolve") {
    return normalized;
  }
  throw new RangeError(
    `Unsupported conflict-action value "${raw}": expected "escalate" or "resolve"`,
  );
}

export function evaluateStaleBaseSyncPlan(input: StaleBaseSyncPlanInput): StaleBaseSyncPlan {
  if (input.syncMode === "none") {
    return {
      shouldMerge: false,
      reason: "stale-base-sync is disabled (none)",
    };
  }
  if (input.isCrossRepository) {
    return {
      shouldMerge: false,
      reason: "cannot merge base into a cross-repository fork branch",
    };
  }
  if (input.isInMergeQueue) {
    return {
      shouldMerge: false,
      reason: "PR is already in the merge queue",
    };
  }
  const targetBranch = input.headRef.trim();
  const baseRef = input.baseRef.trim();
  const rawMergeGroupBaseSha = (input.mergeGroupBaseSha ?? "").trim();
  const validMergeGroupBaseSha = SHA_PATTERN.test(rawMergeGroupBaseSha)
    ? rawMergeGroupBaseSha.toLowerCase()
    : "";
  const sourceRef = validMergeGroupBaseSha || baseRef;

  if (targetBranch === "" || sourceRef === "") {
    return {
      shouldMerge: false,
      reason: "missing PR head branch or base merge source",
    };
  }
  if (baseRef !== "" && targetBranch === baseRef) {
    return {
      shouldMerge: false,
      reason: "PR head branch matches base branch",
    };
  }

  const prSuffix =
    typeof input.prNumber === "number" && Number.isInteger(input.prNumber) && input.prNumber > 0
      ? ` for PR #${input.prNumber}`
      : "";
  const sourceLabel = validMergeGroupBaseSha
    ? `${baseRef || "base"} (${validMergeGroupBaseSha.slice(0, 7)})`
    : sourceRef;

  return {
    shouldMerge: true,
    targetBranch,
    sourceRef,
    commitMessage: `chore(unblock): merge ${sourceLabel} into ${targetBranch}${prSuffix}`,
    conflictAction: input.conflictAction,
    hasAgentWork: input.hasAgentWork ?? true,
  };
}

export function classifyBranchMergeResponse(
  response: BranchMergeHttpResponse,
): StaleBaseMergeResult {
  if (response.status === 201) {
    const commitSha = (response.commitSha ?? "").trim();
    if (commitSha === "") {
      throw new StaleBaseMergeError(
        201,
        "GitHub merge API returned 201 Created without a merge commit SHA",
      );
    }
    return { outcome: "merged", commitSha };
  }
  if (response.status === 204) {
    return { outcome: "already-current" };
  }
  if (response.status === 409) {
    const detail = (response.message ?? "").trim();
    return {
      outcome: "conflict",
      message: detail || "Merge conflict when syncing PR branch with base",
    };
  }
  const detail = (response.message ?? "").trim();
  throw new StaleBaseMergeError(
    response.status,
    `GitHub branch merge failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
  );
}

export function resolveStaleBaseVerdict(
  result: StaleBaseMergeResult,
  conflictAction: ConflictAction,
  hasAgentWork = true,
): StaleBaseActionVerdict {
  if (result.outcome === "merged") {
    return { action: "exit-synced", commitSha: result.commitSha };
  }
  if (result.outcome === "already-current") {
    return hasAgentWork
      ? {
          action: "proceed-to-agent",
          reason: "PR branch is already up to date with base",
        }
      : {
          action: "exit-no-work",
          reason:
            "PR branch is already up to date with base and no failing checks or unresolved threads remain",
        };
  }
  if (conflictAction === "resolve") {
    return {
      action: "proceed-to-agent",
      reason:
        "Merge conflict detected when syncing base; delegating resolution to agent (conflict-action=resolve)",
    };
  }
  return {
    action: "escalate-conflict",
    message: result.message,
  };
}

export async function executeStaleBaseMerge(
  input: ExecuteStaleBaseMergeInput,
): Promise<ExecuteStaleBaseMergeOutput> {
  const response = await input.port.mergeBranch({
    owner: input.owner,
    repo: input.repo,
    base: input.plan.targetBranch,
    head: input.plan.sourceRef,
    commitMessage: input.plan.commitMessage,
  });
  const result = classifyBranchMergeResponse(response);
  const verdict = resolveStaleBaseVerdict(
    result,
    input.plan.conflictAction,
    input.plan.hasAgentWork,
  );
  return { result, verdict };
}

function readErrorStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") {
    return undefined;
  }
  const rec = error as {
    readonly status?: unknown;
    readonly response?: { readonly status?: unknown };
  };
  const status = rec.status ?? rec.response?.status;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

function readErrorMessage(error: unknown): string {
  if (error === null || typeof error !== "object") {
    return String(error ?? "");
  }
  const rec = error as {
    readonly response?: { readonly data?: { readonly message?: unknown } };
    readonly message?: unknown;
  };
  const responseMsg = rec.response?.data?.message;
  if (typeof responseMsg === "string" && responseMsg.trim() !== "") {
    return responseMsg.trim();
  }
  if (typeof rec.message === "string" && rec.message.trim() !== "") {
    return rec.message.trim();
  }
  return "";
}

type OctokitMergeResponse = Awaited<ReturnType<OctokitReposMergeClient["merge"]>>;

function toBranchMergeResponse({ status, data }: OctokitMergeResponse): BranchMergeHttpResponse {
  const impliedStatus = data?.sha ? 201 : 204;
  return {
    status: typeof status === "number" ? status : impliedStatus,
    ...(typeof data?.sha === "string" ? { commitSha: data.sha } : {}),
    ...(typeof data?.message === "string" ? { message: data.message } : {}),
  };
}

export function createOctokitBranchMergePort(
  reposClient: OctokitReposMergeClient,
): BranchMergePort {
  return {
    async mergeBranch(request: BranchMergeRequest): Promise<BranchMergeHttpResponse> {
      try {
        return toBranchMergeResponse(
          await reposClient.merge({
            owner: request.owner,
            repo: request.repo,
            base: request.base,
            head: request.head,
            commit_message: request.commitMessage,
          }),
        );
      } catch (error) {
        const status = readErrorStatus(error);
        if (status === undefined) throw error;
        const message = readErrorMessage(error);
        return { status, message: status === 409 ? message || "Merge conflict" : message };
      }
    },
  };
}
