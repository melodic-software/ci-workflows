import {
  type CasualtyJobSnapshot,
  type CasualtyRunCandidate,
  type PlannedWorkflowDispatch,
  REQUEUE_METHOD,
  REQUEUE_SKIP_REASONS,
  type RequeuePlan,
  type SkippedCasualty,
} from "./types.ts";

const FAILURE_CONCLUSION = "failure";
const DEFAULT_MAX_REQUEUES = 1;

const SPENDING_LIMIT_ANNOTATION_PATTERNS: readonly RegExp[] = [
  /spending\s+limit/iu,
  /billing\s+limit/iu,
  /account\s+payments\s+have\s+failed/iu,
  /actions\s+minutes\s+(?:quota\s+)?exhausted/iu,
  /exceeded\s+.*budget/iu,
];

export interface RequeuePlanningOptions {
  readonly maxRequeuesPerRunKey?: number;
  readonly priorRequeueCounts?: Readonly<Record<string, number>>;
}

export function buildRequeueKey(
  repo: string,
  workflowId: string | number,
  headSha: string,
): string {
  return `${repo}::${String(workflowId)}::${headSha}`;
}

export function findSpendingLimitAnnotation(
  annotations: readonly string[],
): string | undefined {
  for (const annotation of annotations) {
    const matched = SPENDING_LIMIT_ANNOTATION_PATTERNS.some((pattern) =>
      pattern.test(annotation),
    );
    if (matched) {
      return annotation;
    }
  }
  return undefined;
}

function findZeroStepSpendingCasualty(jobs: readonly CasualtyJobSnapshot[]): {
  readonly hasZeroStepJob: boolean;
  readonly matchedAnnotation?: string;
} {
  let hasZeroStepJob = false;
  for (const job of jobs) {
    if (job.stepsCount === 0) {
      hasZeroStepJob = true;
      const annotation = findSpendingLimitAnnotation(job.annotations);
      if (annotation !== undefined) {
        return { hasZeroStepJob: true, matchedAnnotation: annotation };
      }
    }
  }
  return { hasZeroStepJob };
}

function hasDispatchTarget(candidate: CasualtyRunCandidate): boolean {
  const hasWorkflowId = String(candidate.workflowId).trim().length > 0;
  const hasBranch = candidate.headBranch.trim().length > 0;
  return candidate.supportsWorkflowDispatch && hasWorkflowId && hasBranch;
}

export function planFreshEventRequeues(
  candidates: readonly CasualtyRunCandidate[],
  options: RequeuePlanningOptions = {},
): RequeuePlan {
  const maxRequeues = options.maxRequeuesPerRunKey ?? DEFAULT_MAX_REQUEUES;
  const counts = new Map<string, number>(
    Object.entries(options.priorRequeueCounts ?? {}),
  );

  const dispatches: PlannedWorkflowDispatch[] = [];
  const skipped: SkippedCasualty[] = [];

  for (const candidate of candidates) {
    const key = buildRequeueKey(
      candidate.repo,
      candidate.workflowId,
      candidate.headSha,
    );

    if (candidate.conclusion !== FAILURE_CONCLUSION) {
      skipped.push(
        Object.freeze({
          key,
          repo: candidate.repo,
          workflowId: candidate.workflowId,
          sourceRunId: candidate.runId,
          reason: REQUEUE_SKIP_REASONS.NOT_FAILURE,
        }),
      );
      continue;
    }

    const jobMatch = findZeroStepSpendingCasualty(candidate.jobs);
    if (!jobMatch.hasZeroStepJob) {
      skipped.push(
        Object.freeze({
          key,
          repo: candidate.repo,
          workflowId: candidate.workflowId,
          sourceRunId: candidate.runId,
          reason: REQUEUE_SKIP_REASONS.STEPS_EXECUTED,
        }),
      );
      continue;
    }

    if (jobMatch.matchedAnnotation === undefined) {
      skipped.push(
        Object.freeze({
          key,
          repo: candidate.repo,
          workflowId: candidate.workflowId,
          sourceRunId: candidate.runId,
          reason: REQUEUE_SKIP_REASONS.NOT_SPENDING_LIMIT_CAUSE,
        }),
      );
      continue;
    }

    if (!hasDispatchTarget(candidate)) {
      skipped.push(
        Object.freeze({
          key,
          repo: candidate.repo,
          workflowId: candidate.workflowId,
          sourceRunId: candidate.runId,
          reason: REQUEUE_SKIP_REASONS.MISSING_DISPATCH_TARGET,
        }),
      );
      continue;
    }

    const priorCount = counts.get(key) ?? 0;
    if (priorCount >= maxRequeues) {
      skipped.push(
        Object.freeze({
          key,
          repo: candidate.repo,
          workflowId: candidate.workflowId,
          sourceRunId: candidate.runId,
          reason: REQUEUE_SKIP_REASONS.MAX_REQUEUES_REACHED,
        }),
      );
      continue;
    }

    counts.set(key, priorCount + 1);
    dispatches.push(
      Object.freeze({
        key,
        method: REQUEUE_METHOD,
        repo: candidate.repo,
        workflowId: candidate.workflowId,
        ref: candidate.headBranch,
        headSha: candidate.headSha,
        sourceRunId: candidate.runId,
        matchedAnnotation: jobMatch.matchedAnnotation,
      }),
    );
  }

  return Object.freeze({
    maxRequeuesPerRunKey: maxRequeues,
    dispatches: Object.freeze(dispatches),
    skipped: Object.freeze(skipped),
  });
}
