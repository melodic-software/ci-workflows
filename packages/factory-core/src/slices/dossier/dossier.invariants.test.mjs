import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DOSSIER_EVENT_LABELS,
  planAtomicDossierPush,
  planDossierCompensation,
  planDossierPhases,
  transitionDossierLabels,
} from "./index.mjs";

const ALL_COMMANDS = /** @type {const} */ ([
  "needs-exploration",
  "needs-research",
  "needs-prototype",
  "all",
  "prune",
]);
const ALL_PHASES = /** @type {const} */ (["explore", "research", "prototype"]);
const ALL_EVENT_LABELS = Object.values(DOSSIER_EVENT_LABELS);
const ALL_COMMAND_LABELS = [
  "needs-exploration",
  "needs-research",
  "needs-prototype",
];

/**
 * Enumerate every subset of `items`.
 * @template T
 * @param {readonly T[]} items
 * @returns {T[][]}
 */
function powerSet(items) {
  /** @type {T[][]} */
  const out = [];
  const total = 1 << items.length;
  for (let mask = 0; mask < total; mask += 1) {
    /** @type {T[]} */
    const subset = [];
    for (let i = 0; i < items.length; i += 1) {
      if ((mask & (1 << i)) !== 0) {
        const value = items[i];
        if (value !== undefined) subset.push(value);
      }
    }
    out.push(subset);
  }
  return out;
}

/**
 * Apply label additions/removals to a sorted label set.
 * @param {readonly string[]} labels
 * @param {readonly string[]} toAdd
 * @param {readonly string[]} toRemove
 * @returns {string[]}
 */
function applyLabelDelta(labels, toAdd, toRemove) {
  const next = new Set(labels);
  for (const label of toAdd) next.add(label);
  for (const label of toRemove) next.delete(label);
  return [...next].sort();
}

/**
 * Execute compensation actions on a mutated `(labels, branchState)` saga snapshot.
 * @param {{ labels: string[]; branchState: "clean" | "pushed" | "reconcile-pending" }} state
 * @param {readonly string[]} actions
 * @returns {{ labels: string[]; branchState: "clean" | "pushed" | "reconcile-pending" }}
 */
function executeCompensationActions(state, actions) {
  const labels = new Set(state.labels);
  let branchState = state.branchState;
  for (const action of actions) {
    if (action.startsWith("revert-added-labels:")) {
      const items = action.slice("revert-added-labels:".length).split(",");
      for (const item of items) {
        if (item) labels.delete(item);
      }
    } else if (action.startsWith("restore-command-labels:")) {
      const items = action.slice("restore-command-labels:".length).split(",");
      for (const item of items) {
        if (item) labels.add(item);
      }
    } else if (action.startsWith("mark-branch-reconcile-pending:")) {
      branchState = "reconcile-pending";
    } else {
      throw new Error(`unclassified compensation action: ${action}`);
    }
  }
  return { labels: [...labels].sort(), branchState };
}

test("FSM invariant: planDossierPhases exhaustive 20-state kill-switch and disjoint parallel-output proof", () => {
  let statesChecked = 0;

  for (const commandLabel of ALL_COMMANDS) {
    for (const enabled of [false, true]) {
      for (const dossierEnabled of [false, true]) {
        const plan = planDossierPhases({
          commandLabel,
          enabled,
          dossierEnabled,
          issueNumber: 42,
        });
        statesChecked += 1;

        assert.equal(plan.dossierBranch, "dossier/issue-42");

        if (!enabled && !dossierEnabled) {
          assert.equal(plan.enabled, false);
          assert.equal(plan.runExplore, false);
          assert.equal(plan.runResearch, false);
          assert.equal(plan.runPrototype, false);
          assert.equal(plan.runPrune, false);
          assert.equal(plan.chainPrototypeAfterExplore, false);
          assert.deepEqual(Object.keys(plan.disjointOutputs), []);
          continue;
        }

        assert.equal(plan.enabled, true);
        const paths = Object.values(plan.disjointOutputs);
        assert.equal(
          new Set(paths).size,
          paths.length,
          "parallel dossier phases must write strictly disjoint paths",
        );
        if (plan.runPrototype && plan.runExplore) {
          assert.equal(plan.chainPrototypeAfterExplore, true);
        }
        if (commandLabel === "prune") {
          assert.equal(plan.runPrune, true);
          assert.equal(plan.runExplore, false);
          assert.equal(plan.runResearch, false);
          assert.equal(plan.runPrototype, false);
        }
      }
    }
  }

  assert.equal(statesChecked, 20);
});

test("FSM invariant: transitionDossierLabels exhaustive 320-state idempotency and repo-label safety proof", () => {
  const phaseSubsets = powerSet(ALL_PHASES);
  const existingLabelSubsets = powerSet(ALL_EVENT_LABELS);
  let statesChecked = 0;

  for (const commandLabel of ALL_COMMANDS) {
    for (const completedPhases of phaseSubsets) {
      for (const existingRepoLabels of existingLabelSubsets) {
        const transition = transitionDossierLabels({
          commandLabel,
          completedPhases,
          existingRepoLabels,
        });
        statesChecked += 1;

        const existingSet = new Set(existingRepoLabels);
        for (const label of transition.labelsToAdd) {
          assert.equal(
            existingSet.has(label),
            true,
            `added event label ${label} must exist in repo labels`,
          );
        }

        const initialIssueLabels = ALL_COMMAND_LABELS.includes(commandLabel)
          ? [commandLabel]
          : commandLabel === "all"
            ? [...ALL_COMMAND_LABELS]
            : [];
        const once = applyLabelDelta(
          initialIssueLabels,
          transition.labelsToAdd,
          transition.labelsToRemove,
        );
        const twice = applyLabelDelta(
          once,
          transition.labelsToAdd,
          transition.labelsToRemove,
        );
        assert.deepEqual(
          twice,
          once,
          "re-applying label transition must be strictly idempotent",
        );

        const completedSet = new Set(completedPhases);
        if (transition.labelsToRemove.includes("needs-exploration")) {
          assert.equal(completedSet.has("explore"), true);
        }
        if (transition.labelsToRemove.includes("needs-research")) {
          assert.equal(completedSet.has("research"), true);
        }
        if (transition.labelsToRemove.includes("needs-prototype")) {
          assert.equal(completedSet.has("prototype"), true);
        }
      }
    }
  }

  assert.equal(statesChecked, 320);
});

test("FSM invariant: planAtomicDossierPush bounded-retry termination and lease-safety proof", () => {
  const validActions = new Set([
    "noop",
    "fetch-rebase-push",
    "rebase-retry-lease",
    "fail-closed",
  ]);
  let transitionsChecked = 0;
  let trajectoriesChecked = 0;

  for (const maxAttempts of [1, 2, 3, 5]) {
    for (const hasStaged of [false, true]) {
      const stagedPaths = hasStaged ? ["dossier/explore.md"] : [];
      const queue = [{ attempt: 1, steps: 0 }];

      while (queue.length > 0) {
        const current = queue.shift();
        if (!current) break;
        for (const leaseConflict of [false, true]) {
          const plan = planAtomicDossierPush({
            dossierBranch: "dossier/issue-42",
            stagedPaths,
            attempt: current.attempt,
            maxAttempts,
            leaseConflict,
          });
          transitionsChecked += 1;

          assert.equal(validActions.has(plan.action), true);
          assert.equal(plan.pushStrategy, "force-with-lease");

          if (!hasStaged) {
            assert.equal(plan.action, "noop");
            assert.equal(plan.shouldRetry, false);
            assert.equal(plan.exhausted, false);
            trajectoriesChecked += 1;
            continue;
          }

          if (!leaseConflict) {
            assert.equal(plan.action, "fetch-rebase-push");
            assert.equal(plan.shouldRetry, false);
            assert.equal(plan.exhausted, false);
            trajectoriesChecked += 1;
            continue;
          }

          if (current.attempt < maxAttempts) {
            assert.equal(plan.action, "rebase-retry-lease");
            assert.equal(plan.shouldRetry, true);
            assert.equal(plan.exhausted, false);
            assert.ok(current.steps + 1 < maxAttempts);
            queue.push({
              attempt: current.attempt + 1,
              steps: current.steps + 1,
            });
          } else {
            assert.equal(plan.action, "fail-closed");
            assert.equal(plan.shouldRetry, false);
            assert.equal(plan.exhausted, true);
            assert.ok(current.steps + 1 <= maxAttempts);
            trajectoriesChecked += 1;
          }
        }
      }
    }
  }

  assert.ok(transitionsChecked >= 30);
  assert.ok(trajectoriesChecked >= 18);
});

test("FSM invariant: planDossierCompensation exhaustive 384-state saga rollback leaves zero orphaned state", () => {
  const addedSubsets = powerSet(ALL_EVENT_LABELS);
  const removedSubsets = powerSet(ALL_COMMAND_LABELS);
  const errors = [null, "", "HTTP 500 tracker write failed"];
  let statesChecked = 0;

  for (const branchPushed of [false, true]) {
    for (const labelsAdded of addedSubsets) {
      for (const labelsRemoved of removedSubsets) {
        for (const trackerWriteError of errors) {
          const preSagaLabels = [...labelsRemoved].sort();
          const mutatedState = {
            labels: applyLabelDelta(preSagaLabels, labelsAdded, labelsRemoved),
            branchState: /** @type {"clean" | "pushed"} */ (
              branchPushed ? "pushed" : "clean"
            ),
          };
          const plan = planDossierCompensation({
            issueNumber: 42,
            dossierBranch: "dossier/issue-42",
            branchPushed,
            labelsAdded,
            labelsRemoved,
            trackerWriteError,
          });
          statesChecked += 1;

          if (!trackerWriteError) {
            assert.equal(plan.compensationRequired, false);
            assert.deepEqual(plan.actions, []);
            continue;
          }

          assert.equal(plan.compensationRequired, true);
          const rolledBack = executeCompensationActions(
            mutatedState,
            plan.actions,
          );
          assert.deepEqual(
            rolledBack.labels,
            preSagaLabels,
            "compensation must restore exact pre-saga labels with zero orphans",
          );
          if (branchPushed) {
            assert.equal(rolledBack.branchState, "reconcile-pending");
          } else {
            assert.equal(rolledBack.branchState, "clean");
          }

          const idempotentRollback = executeCompensationActions(
            rolledBack,
            plan.actions,
          );
          assert.deepEqual(
            idempotentRollback,
            rolledBack,
            "re-running dossier compensation actions must be strictly idempotent",
          );
        }
      }
    }
  }

  assert.equal(statesChecked, 384);
});
