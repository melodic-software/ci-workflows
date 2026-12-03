/**
 * Wave 3.2 parallel-read / atomic-push dossier state machine:
 * - Command -> event label transitions (`needs-exploration` -> `explored`, etc.)
 * - Parallel disjoint read phases (`explore.md`, `research.md`), chaining `prototype` after `explore`
 * - Atomic `fetch --rebase` + `--force-with-lease` push state & compensation-required tracker handling
 */

export const DOSSIER_COMMAND_LABELS = Object.freeze([
  "needs-exploration",
  "needs-research",
  "needs-prototype",
]);

export const DOSSIER_EVENT_LABELS = Object.freeze({
  explore: "explored",
  research: "researched",
  prototype: "prototyped",
});

export const DOSSIER_DISJOINT_PATHS = Object.freeze({
  explore: "dossier/explore.md",
  research: "dossier/research.md",
  prototype: "dossier/prototype/",
});

const SUPPORTED_COMMANDS = new Set([
  "needs-exploration",
  "needs-research",
  "needs-prototype",
  "all",
  "prune",
]);

/**
 * Plan parallel read phases, prototype chaining, and prune target for a dossier run.
 * @param {{
 *   readonly commandLabel: string;
 *   readonly enabled: boolean;
 *   readonly dossierEnabled?: boolean;
 *   readonly branchPrefix?: string;
 *   readonly issueNumber: number;
 * }} params
 */
export function planDossierPhases({
  commandLabel,
  enabled,
  dossierEnabled = false,
  branchPrefix = "dossier/issue-",
  issueNumber,
}) {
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

/**
 * Compute past-tense event labels to add and command labels to remove.
 * @param {{
 *   readonly commandLabel: string;
 *   readonly completedPhases: readonly ("explore" | "research" | "prototype")[];
 *   readonly existingRepoLabels: readonly string[];
 * }} params
 */
export function transitionDossierLabels({
  commandLabel,
  completedPhases,
  existingRepoLabels,
}) {
  const existingSet = new Set(existingRepoLabels);
  /** @type {string[]} */
  const labelsToAdd = [];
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
  if (
    commandLabel === "needs-prototype" &&
    completedPhases.length > 0 &&
    existingSet.has("prototyped") &&
    !labelsToAdd.includes("prototyped")
  ) {
    labelsToAdd.push("prototyped");
  }

  /** @type {string[]} */
  const labelsToRemove = [];
  if (DOSSIER_COMMAND_LABELS.includes(commandLabel)) {
    labelsToRemove.push(commandLabel);
  } else if (commandLabel === "all") {
    for (const cmd of DOSSIER_COMMAND_LABELS) {
      if (
        (cmd === "needs-exploration" && completedPhases.includes("explore")) ||
        (cmd === "needs-research" && completedPhases.includes("research")) ||
        (cmd === "needs-prototype" && completedPhases.includes("prototype"))
      ) {
        labelsToRemove.push(cmd);
      }
    }
  }

  return Object.freeze({
    labelsToAdd: Object.freeze(labelsToAdd),
    labelsToRemove: Object.freeze(labelsToRemove),
  });
}

/**
 * Plan atomic rebase-and-push state for `dossier/issue-<N>` with bounded retry on lease conflict.
 * @param {{
 *   readonly dossierBranch: string;
 *   readonly stagedPaths: readonly string[];
 *   readonly attempt: number;
 *   readonly maxAttempts?: number;
 *   readonly leaseConflict?: boolean;
 * }} params
 */
export function planAtomicDossierPush({
  dossierBranch,
  stagedPaths,
  attempt,
  maxAttempts = 3,
  leaseConflict = false,
}) {
  if (stagedPaths.length === 0) {
    return Object.freeze({
      action: /** @type {const} */ ("noop"),
      shouldRetry: false,
      exhausted: false,
      pushStrategy: /** @type {const} */ ("force-with-lease"),
      dossierBranch,
    });
  }
  if (!leaseConflict) {
    return Object.freeze({
      action: /** @type {const} */ ("fetch-rebase-push"),
      shouldRetry: false,
      exhausted: false,
      pushStrategy: /** @type {const} */ ("force-with-lease"),
      dossierBranch,
    });
  }
  const canRetry = attempt < maxAttempts;
  return Object.freeze({
    action: /** @type {"rebase-retry-lease" | "fail-closed"} */ (
      canRetry ? "rebase-retry-lease" : "fail-closed"
    ),
    shouldRetry: canRetry,
    exhausted: !canRetry,
    pushStrategy: /** @type {const} */ ("force-with-lease"),
    dossierBranch,
  });
}

/**
 * Compute compensation actions when a tracker write fails after branch mutation.
 * @param {{
 *   readonly issueNumber: number;
 *   readonly dossierBranch: string;
 *   readonly branchPushed: boolean;
 *   readonly labelsAdded: readonly string[];
 *   readonly labelsRemoved: readonly string[];
 *   readonly trackerWriteError: string | null;
 * }} params
 */
export function planDossierCompensation({
  issueNumber,
  dossierBranch,
  branchPushed,
  labelsAdded,
  labelsRemoved,
  trackerWriteError,
}) {
  if (!trackerWriteError) {
    return Object.freeze({
      compensationRequired: false,
      actions: Object.freeze([]),
      summary: `dossier state consistent for issue #${issueNumber}`,
    });
  }
  /** @type {string[]} */
  const actions = [];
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
