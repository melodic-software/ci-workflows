/**
 * Pure stale-base merge planning, response classification, conflict strategy
 * dispatch, and thin REST adapter for `POST /repos/{owner}/{repo}/merges`.
 */

export type StaleBaseSyncMode = "merge" | "none";
/**
 * `resolve` hands the conflict to the agent, whose patch is published as a commit
 * with one parent, so GitHub still merges the pull request from the old base. A
 * resolution that differs from the base's text in the conflicting lines conflicts
 * again; only a commit that also has the base as a parent settles it.
 */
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
  /** PR head branch receiving the base merge commit. */
  readonly base: string;
  /** Base branch name or 40-hex merge-group base SHA merged into `base`. */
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

const FULL_SHA_RE = /^[0-9a-f]{40}$/iu;

/**
 * Resolve the configured `stale-base-sync` policy.
 * Defaults to `"merge"` for `merge_group` triggers and `"none"` otherwise so
 * non-merge-queue callers keep existing behavior unless explicitly opted in.
 */
export function resolveStaleBaseSyncMode(
  raw: string | undefined,
  triggerEvent?: string | undefined,
): StaleBaseSyncMode {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (normalized === "") {
    return (triggerEvent ?? "").trim().toLowerCase() === "merge_group"
      ? "merge"
      : "none";
  }
  if (normalized === "merge" || normalized === "none") {
    return normalized;
  }
  throw new RangeError(
    `Unsupported stale-base-sync value "${raw}": expected "merge" or "none"`,
  );
}

/**
 * Resolve the configured `conflict-action` policy (`"escalate"` or `"resolve"`).
 * Defaults to `"escalate"` when omitted.
 */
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

/**
 * Pure pre-flight planner determining whether and how to merge the base ref
 * (or deterministic `mergeGroupBaseSha`) into the PR head branch.
 */
export function evaluateStaleBaseSyncPlan(
  input: StaleBaseSyncPlanInput,
): StaleBaseSyncPlan {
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
  const validMergeGroupBaseSha = FULL_SHA_RE.test(rawMergeGroupBaseSha)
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
    typeof input.prNumber === "number" &&
    Number.isInteger(input.prNumber) &&
    input.prNumber > 0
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

/**
 * Classify a GitHub `POST /repos/{owner}/{repo}/merges` HTTP response into the
 * typed discriminated union (`merged | already-current | conflict`).
 */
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

/**
 * Pure strategy resolver mapping a merge outcome + configured `conflict-action`
 * into the workflow's next action verdict.
 */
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

/**
 * Execute a planned stale-base merge against the injected `BranchMergePort`
 * and return both the classified merge result and next-action verdict.
 */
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
  return typeof status === "number" && Number.isInteger(status)
    ? status
    : undefined;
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

/**
 * Thin Octokit REST adapter implementing `BranchMergePort` over
 * `github.rest.repos.merge` (`POST /repos/{owner}/{repo}/merges`).
 * Translates both returned and thrown HTTP 409 responses into structured
 * `BranchMergeHttpResponse` values without leaking Octokit internals.
 */
export function createOctokitBranchMergePort(
  reposClient: OctokitReposMergeClient,
): BranchMergePort {
  return {
    async mergeBranch(
      request: BranchMergeRequest,
    ): Promise<BranchMergeHttpResponse> {
      try {
        const res = await reposClient.merge({
          owner: request.owner,
          repo: request.repo,
          base: request.base,
          head: request.head,
          commit_message: request.commitMessage,
        });
        const status =
          typeof res.status === "number"
            ? res.status
            : res.data?.sha
              ? 201
              : 204;
        return {
          status,
          ...(typeof res.data?.sha === "string"
            ? { commitSha: res.data.sha }
            : {}),
          ...(typeof res.data?.message === "string"
            ? { message: res.data.message }
            : {}),
        };
      } catch (error) {
        const status = readErrorStatus(error);
        if (status === 409) {
          return {
            status: 409,
            message: readErrorMessage(error) || "Merge conflict",
          };
        }
        if (status !== undefined) {
          return {
            status,
            message: readErrorMessage(error),
          };
        }
        throw error;
      }
    },
  };
}
