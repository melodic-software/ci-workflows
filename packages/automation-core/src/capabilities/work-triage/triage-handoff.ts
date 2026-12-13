import type { WorkItemId, WorkItemRef } from "#shared/kernel/index.ts";

export type TriageNextAction =
  | "explore"
  | "research"
  | "implement"
  | "close-already-fixed"
  | "hold-human";

export interface TriageInvestigationChainInput {
  readonly workItemId: WorkItemId;
  readonly admitted: boolean;
  readonly explorationCompleted: boolean;
  readonly researchCompleted: boolean;
  readonly existingFixVerified: boolean;
  readonly requiresResearch: boolean;
}

export interface TriageInvestigationChainDecision {
  readonly workItemId: WorkItemId;
  readonly nextAction: TriageNextAction;
  readonly ownerCapability:
    | "work-triage"
    | "exploration"
    | "research"
    | "work-implementation";
  readonly reason: string;
}

export interface TriageInvestigationHandoffPayload {
  readonly schemaVersion: 1;
  readonly workItemRef: WorkItemRef;
  readonly nextAction: TriageNextAction;
  readonly bodySha256: string;
  readonly candidatePaths: readonly string[];
  readonly summary: string;
}

/**
 * Evaluate the #1454/#1456 single-owner investigation chain (`explore` then optional
 * `research`, short-circuiting cleanly when existing fix is verified).
 */
export function evaluateTriageInvestigationChain(
  input: TriageInvestigationChainInput,
): TriageInvestigationChainDecision {
  if (!input.admitted) {
    return {
      workItemId: input.workItemId,
      nextAction: "hold-human",
      ownerCapability: "work-triage",
      reason: "Work item did not pass triage admission gates",
    };
  }
  if (input.existingFixVerified) {
    return {
      workItemId: input.workItemId,
      nextAction: "close-already-fixed",
      ownerCapability: "exploration",
      reason:
        "Existing fix verified on default branch; no implementation needed",
    };
  }
  if (!input.explorationCompleted) {
    return {
      workItemId: input.workItemId,
      nextAction: "explore",
      ownerCapability: "exploration",
      reason:
        "Exploration owns codebase inspection and verify-existing-fix before research",
    };
  }
  if (input.requiresResearch && !input.researchCompleted) {
    return {
      workItemId: input.workItemId,
      nextAction: "research",
      ownerCapability: "research",
      reason:
        "Research owns design plan generation after exploration completes",
    };
  }
  return {
    workItemId: input.workItemId,
    nextAction: "implement",
    ownerCapability: "work-implementation",
    reason:
      "Required investigation phases satisfied; ready for implementation slot",
  };
}

/** Build structured deterministic handoff payload passed from triage to downstream runners. */
export function buildTriageInvestigationHandoffPayload(input: {
  readonly workItemRef: WorkItemRef;
  readonly nextAction: TriageNextAction;
  readonly bodySha256: string;
  readonly candidatePaths?: readonly string[];
  readonly summary: string;
}): TriageInvestigationHandoffPayload {
  return {
    schemaVersion: 1,
    workItemRef: input.workItemRef,
    nextAction: input.nextAction,
    bodySha256: input.bodySha256,
    candidatePaths: input.candidatePaths ?? [],
    summary: input.summary,
  };
}

/** Parse and validate an investigation handoff payload at workflow boundaries. */
export function resolveTriageInvestigationHandoff(
  raw: unknown,
):
  | { readonly ok: true; readonly payload: TriageInvestigationHandoffPayload }
  | { readonly ok: false; readonly reason: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "Handoff payload must be an object" };
  }
  const obj = raw as Readonly<Record<string, unknown>>;
  if (obj.schemaVersion !== 1) {
    return { ok: false, reason: "Unsupported handoff schemaVersion" };
  }
  const ref = obj.workItemRef;
  if (
    typeof ref !== "object" ||
    ref === null ||
    typeof (ref as { readonly id?: unknown }).id !== "string" ||
    typeof (ref as { readonly provider?: unknown }).provider !== "string" ||
    typeof (ref as { readonly url?: unknown }).url !== "string"
  ) {
    return {
      ok: false,
      reason: "Missing valid workItemRef with string WorkItemId",
    };
  }
  if (typeof obj.bodySha256 !== "string" || obj.bodySha256.length === 0) {
    return { ok: false, reason: "Missing bodySha256 digest" };
  }
  if (typeof obj.nextAction !== "string") {
    return { ok: false, reason: "Missing nextAction" };
  }
  const candidatePaths = Array.isArray(obj.candidatePaths)
    ? obj.candidatePaths.filter((p): p is string => typeof p === "string")
    : [];
  const summary = typeof obj.summary === "string" ? obj.summary : "";
  return {
    ok: true,
    payload: {
      schemaVersion: 1,
      workItemRef: ref as WorkItemRef,
      nextAction: obj.nextAction as TriageNextAction,
      bodySha256: obj.bodySha256,
      candidatePaths,
      summary,
    },
  };
}
