/**
 * Wave 3.2 parallel-read / atomic-push dossier state machine:
 * - Command -> event label transitions (`needs-exploration` -> `explored`, etc.)
 * - Parallel disjoint read phases (`explore.md`, `research.md`), chaining `prototype` after `explore`
 * - Atomic `fetch --rebase` + `--force-with-lease` push state & compensation-required tracker handling
 */

export type DossierPhase = "explore" | "research" | "prototype";

export const DOSSIER_COMMAND_LABELS: readonly string[] = Object.freeze([
  "needs-exploration",
  "needs-research",
  "needs-prototype",
]);

export const DOSSIER_EVENT_LABELS: Readonly<Record<DossierPhase, string>> =
  Object.freeze({
    explore: "explored",
    research: "researched",
    prototype: "prototyped",
  });

export const DOSSIER_DISJOINT_PATHS: Readonly<Record<DossierPhase, string>> =
  Object.freeze({
    explore: "dossier/explore.md",
    research: "dossier/research.md",
    prototype: "dossier/prototype/",
  });

const SUPPORTED_COMMANDS = new Set<string>([
  "needs-exploration",
  "needs-research",
  "needs-prototype",
  "all",
  "prune",
]);

export interface PlanDossierPhasesParams {
  readonly commandLabel: string;
  readonly enabled: boolean;
  readonly dossierEnabled?: boolean;
  readonly branchPrefix?: string;
  readonly issueNumber: number;
}

export interface DossierPhasePlan {
  readonly enabled: boolean;
  readonly dossierBranch: string;
  readonly runExplore: boolean;
  readonly runResearch: boolean;
  readonly runPrototype: boolean;
  readonly chainPrototypeAfterExplore: boolean;
  readonly runPrune: boolean;
  readonly disjointOutputs: Readonly<Record<string, string>>;
}

/**
 * Plan parallel read phases, prototype chaining, and prune target for a dossier run.
 */
export function planDossierPhases({
  commandLabel,
  enabled,
  dossierEnabled = false,
  branchPrefix = "dossier/issue-",
  issueNumber,
}: PlanDossierPhasesParams): DossierPhasePlan {
  if (!Number.isInteger(issueNumber) || issueNumber < 1) {
    throw new RangeError("issueNumber must be a positive integer");
  }
  if (!SUPPORTED_COMMANDS.has(commandLabel)) {
    throw new RangeError(`unsupported dossier command-label: ${commandLabel}`);
  }
  const active = Boolean(enabled || dossierEnabled);
  const dossierBranch = `${branchPrefix}${issueNumber}`;
  if (!active) {
    return Object.freeze({
      enabled: false,
      dossierBranch,
      runExplore: false,
      runResearch: false,
      runPrototype: false,
      chainPrototypeAfterExplore: false,
      runPrune: false,
      disjointOutputs: Object.freeze({}),
    });
  }

  const runPrune = commandLabel === "prune";
  const runExplore =
    commandLabel === "needs-exploration" ||
    commandLabel === "needs-prototype" ||
    commandLabel === "all";
  const runResearch =
    commandLabel === "needs-research" ||
    commandLabel === "needs-prototype" ||
    commandLabel === "all";
  const runPrototype =
    commandLabel === "needs-prototype" || commandLabel === "all";

  return Object.freeze({
    enabled: true,
    dossierBranch,
    runExplore,
    runResearch,
    runPrototype,
    chainPrototypeAfterExplore: runPrototype && runExplore,
    runPrune,
    disjointOutputs: Object.freeze({
      ...(runExplore ? { explore: DOSSIER_DISJOINT_PATHS.explore } : {}),
      ...(runResearch ? { research: DOSSIER_DISJOINT_PATHS.research } : {}),
      ...(runPrototype ? { prototype: DOSSIER_DISJOINT_PATHS.prototype } : {}),
    }),
  });
}

export interface TransitionDossierLabelsParams {
  readonly commandLabel: string;
  readonly completedPhases: readonly DossierPhase[];
  readonly existingRepoLabels: readonly string[];
}

export interface DossierLabelTransition {
  readonly labelsToAdd: readonly string[];
  readonly labelsToRemove: readonly string[];
}

/**
 * Compute past-tense event labels to add and command labels to remove.
 */
export function transitionDossierLabels({
  commandLabel,
  completedPhases,
  existingRepoLabels,
}: TransitionDossierLabelsParams): DossierLabelTransition {
  const existingSet = new Set(existingRepoLabels);
  const completedSet = new Set(completedPhases);
  const labelsToAdd: string[] = [];
  for (const phase of completedPhases) {
    const eventLabel = DOSSIER_EVENT_LABELS[phase];
    if (
      eventLabel &&
      existingSet.has(eventLabel) &&
      !labelsToAdd.includes(eventLabel)
    ) {
      labelsToAdd.push(eventLabel);
    }
  }

  const commandToPhase: readonly (readonly [string, DossierPhase])[] = [
    ["needs-exploration", "explore"],
    ["needs-research", "research"],
    ["needs-prototype", "prototype"],
  ];
  const labelsToRemove: string[] = [];
  for (const [cmd, phase] of commandToPhase) {
    if (
      (commandLabel === cmd || commandLabel === "all") &&
      completedSet.has(phase)
    ) {
      labelsToRemove.push(cmd);
    }
  }

  return Object.freeze({
    labelsToAdd: Object.freeze(labelsToAdd),
    labelsToRemove: Object.freeze(labelsToRemove),
  });
}

export interface PlanAtomicDossierPushParams {
  readonly dossierBranch: string;
  readonly stagedPaths: readonly string[];
  readonly attempt: number;
  readonly maxAttempts?: number;
  readonly leaseConflict?: boolean;
}

export interface AtomicDossierPushPlan {
  readonly action:
    | "noop"
    | "fetch-rebase-push"
    | "rebase-retry-lease"
    | "fail-closed";
  readonly shouldRetry: boolean;
  readonly exhausted: boolean;
  readonly pushStrategy: "force-with-lease";
  readonly dossierBranch: string;
}

/**
 * Plan atomic rebase-and-push state for `dossier/issue-<N>` with bounded retry on lease conflict.
 */
export function planAtomicDossierPush({
  dossierBranch,
  stagedPaths,
  attempt,
  maxAttempts = 3,
  leaseConflict = false,
}: PlanAtomicDossierPushParams): AtomicDossierPushPlan {
  if (stagedPaths.length === 0) {
    return Object.freeze({
      action: "noop" as const,
      shouldRetry: false,
      exhausted: false,
      pushStrategy: "force-with-lease" as const,
      dossierBranch,
    });
  }
  if (!leaseConflict) {
    return Object.freeze({
      action: "fetch-rebase-push" as const,
      shouldRetry: false,
      exhausted: false,
      pushStrategy: "force-with-lease" as const,
      dossierBranch,
    });
  }
  const canRetry = attempt < maxAttempts;
  return Object.freeze({
    action: canRetry
      ? ("rebase-retry-lease" as const)
      : ("fail-closed" as const),
    shouldRetry: canRetry,
    exhausted: !canRetry,
    pushStrategy: "force-with-lease" as const,
    dossierBranch,
  });
}

export interface PlanDossierCompensationParams {
  readonly issueNumber: number;
  readonly dossierBranch: string;
  readonly branchPushed: boolean;
  readonly labelsAdded: readonly string[];
  readonly labelsRemoved: readonly string[];
  readonly trackerWriteError: string | null;
}

export interface DossierCompensationPlan {
  readonly compensationRequired: boolean;
  readonly actions: readonly string[];
  readonly summary: string;
}

/**
 * Compute compensation actions when a tracker write fails after branch mutation.
 */
export function planDossierCompensation({
  issueNumber,
  dossierBranch,
  branchPushed,
  labelsAdded,
  labelsRemoved,
  trackerWriteError,
}: PlanDossierCompensationParams): DossierCompensationPlan {
  if (!trackerWriteError) {
    return Object.freeze({
      compensationRequired: false,
      actions: Object.freeze([]),
      summary: `dossier state consistent for issue #${issueNumber}`,
    });
  }
  const actions: string[] = [];
  if (labelsAdded.length > 0) {
    actions.push(`revert-added-labels:${labelsAdded.join(",")}`);
  }
  if (labelsRemoved.length > 0) {
    actions.push(`restore-command-labels:${labelsRemoved.join(",")}`);
  }
  if (branchPushed) {
    actions.push(`mark-branch-reconcile-pending:${dossierBranch}`);
  }
  return Object.freeze({
    compensationRequired: true,
    actions: Object.freeze(actions),
    summary: `compensation required for issue #${issueNumber} (${trackerWriteError})`,
  });
}
