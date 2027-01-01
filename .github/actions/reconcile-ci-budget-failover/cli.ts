import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { isPlainObject } from "#automation-core/types";

import workflowCommands from "../../scripts/workflow-commands.cjs";
import { withUnresolvedRepositoryAlert } from "./billing.ts";
import { forecastIncludedAmount } from "./budget-forecast.ts";
import {
  applyLiveEffects,
  findRelevantOverflowTier,
  resolveCurrentRunnerState,
  resolveManualOverride,
  resolveOverflowBilling,
  resolvePrimaryBillingSnapshot,
  resolvePrimaryMeter,
  resolveVariableStore,
  resolveWorkflowDispatcher,
} from "./cli-adapters.ts";
import {
  type CliDependencies,
  type CliExecutionResult,
  type CliRunOptions,
  computeEffectiveDryRun,
  parseCliOptionsFromEnv,
} from "./cli-options.ts";
import { reconcileRepositoryOverrides, runCanaryCleanup } from "./cli-overrides.ts";
import { getPauseTier, getPrimaryTier, loadFailoverPolicyWithProvenance } from "./policy.ts";
import {
  assertOverridesAllowedForCallingRepository,
  assertRawOverridesAllowedForCallingRepository,
  policyNeedsOverflowMeterForOverrides,
} from "./repository-routing.ts";
import { planFreshEventRequeues } from "./requeue.ts";
import { evaluateFailoverTransition } from "./state-machine.ts";
import { renderFailoverStepSummary, serializeGitHubOutputs } from "./summary.ts";
import {
  ALERT_CODES,
  type FailoverPolicy,
  REPOSITORY_ROUTING_STRATEGIES,
  type RequeuePlan,
} from "./types.ts";
import { isWorkflowsSwitchOn, withWorkflowsSwitch } from "./workflows-switch.ts";

export {
  type CliDependencies,
  type CliExecutionResult,
  type CliRunOptions,
  parseCliOptionsFromEnv,
};

const WARNING_ANNOTATION_CODES: ReadonlySet<string> = new Set([
  ALERT_CODES.REPOSITORY_VISIBILITY_UNRESOLVED,
  ALERT_CODES.WORKFLOWS_ALREADY_DISABLED,
  ALERT_CODES.WORKFLOWS_ENABLED_AGAIN,
]);

function planRequeues(
  policy: FailoverPolicy,
  options: CliRunOptions,
  nextTierId: string,
  workflowsDisabled: string | undefined,
): RequeuePlan {
  const isStopped =
    nextTierId === getPauseTier(policy).id || isWorkflowsSwitchOn(workflowsDisabled);
  const toName = (repository: string) => repository.split("/").at(-1)?.toLowerCase();
  const routedNames = new Set(
    policy.repositoryOverrides
      .filter(({ strategy }) => strategy !== REPOSITORY_ROUTING_STRATEGIES.INHERIT_ORG)
      .map(({ repository }) => toName(repository)),
  );
  const candidates = isStopped
    ? []
    : options.requeueCandidates.filter(({ repo }) => !routedNames.has(toName(repo)));
  return planFreshEventRequeues(candidates, {
    maxRequeuesPerRunKey: policy.maxRequeuesPerRunKey,
    priorRequeueCounts: options.priorRequeueCounts,
  });
}

export async function runFailoverCli(
  options: CliRunOptions,
  deps?: CliDependencies,
): Promise<CliExecutionResult> {
  const { policy, provenance: policyProvenance } = loadFailoverPolicyWithProvenance(
    options.policyPath,
    (parsed) => {
      if (isPlainObject(parsed)) {
        assertRawOverridesAllowedForCallingRepository(parsed.repositoryOverrides, options);
      }
    },
  );
  assertOverridesAllowedForCallingRepository(policy, options);
  const variableStore = resolveVariableStore(options, deps);

  if (options.cleanupCanary) {
    return runCanaryCleanup(options, policy, policyProvenance, variableStore);
  }

  const primaryTier = getPrimaryTier(policy);
  const primaryMeter = resolvePrimaryMeter(options, deps);
  const workflowDispatcher = resolveWorkflowDispatcher(options, deps);
  const runnerState = await resolveCurrentRunnerState(options, primaryTier.id, variableStore);
  const effectiveDryRun = computeEffectiveDryRun(options);
  const billing = await resolvePrimaryBillingSnapshot(runnerState, options, policy, primaryMeter);

  const orgOverflowTier = findRelevantOverflowTier({ policy, runnerState, billing, options });
  const overrideOverflowTier =
    options.targetRepo === undefined ? policyNeedsOverflowMeterForOverrides(policy) : undefined;
  const overflowBilling = await resolveOverflowBilling({
    overflowTier: orgOverflowTier ?? overrideOverflowTier,
    options,
    deps,
  });

  const transition = evaluateFailoverTransition({
    policy,
    currentTierId: runnerState.currentTierId,
    currentTierSince: runnerState.ok ? runnerState.currentTierSince : undefined,
    currentRoleValues: runnerState.currentRoleValues,
    utcNow: options.utcNow,
    billing,
    overflowBilling,
    manualOverride: resolveManualOverride(runnerState, options),
  });
  const decision = withUnresolvedRepositoryAlert(
    withWorkflowsSwitch(
      policy,
      { activeTierId: runnerState.currentTierId, workflowsDisabled: runnerState.workflowsDisabled },
      transition,
    ),
    billing,
    options.callingRepositoryVisibility,
  );

  const requeuePlan = planRequeues(
    policy,
    options,
    decision.nextTierId,
    runnerState.workflowsDisabled,
  );

  let appliedPatchCount = 0;
  let dispatchedRequeueCount = 0;
  let orgApplyError: string | undefined;
  try {
    const effects = await applyLiveEffects({
      effectiveDryRun,
      decision,
      requeuePlan,
      variableStore,
      workflowDispatcher,
    });
    appliedPatchCount = effects.appliedPatchCount;
    dispatchedRequeueCount = effects.dispatchedRequeueCount;
  } catch (error) {
    if (options.targetRepo !== undefined || policy.repositoryOverrides.length === 0) {
      throw error;
    }
    orgApplyError = error instanceof Error ? error.message : String(error);
  }

  const repositoryOverrideDecisions = await reconcileRepositoryOverrides({
    policy,
    options,
    deps,
    orgDecision: decision,
    orgStateReadable: runnerState.ok,
    overflowBilling,
    effectiveDryRun,
  });

  const targetScope =
    variableStore === undefined ? undefined : `${variableStore.scope}:${variableStore.targetLabel}`;
  const forecast = forecastIncludedAmount(billing, policy, options.utcNow);
  const summaryContext = {
    spendReport: {
      forecast,
      billing,
      utcNow: options.utcNow,
      callingRepositoryVisibility: options.callingRepositoryVisibility,
    },
    decision,
    requeuePlan,
    dryRun: effectiveDryRun,
    appliedPatchCount,
    dispatchedRequeueCount,
    policyProvenance,
    repositoryOverrideDecisions,
    orgApplyError,
    targetScope,
  };

  const hasDecisionFailure =
    decision.failClosed || repositoryOverrideDecisions.some((item) => item.failClosed);
  return {
    exitCode: hasDecisionFailure || orgApplyError !== undefined ? 1 : 0,
    dryRun: effectiveDryRun,
    policyProvenance,
    decision,
    requeuePlan,
    appliedPatchCount,
    dispatchedRequeueCount,
    ...(repositoryOverrideDecisions.length > 0 ? { repositoryOverrideDecisions } : {}),
    budgetWarning: forecast.warning,
    summaryMarkdown: renderFailoverStepSummary(summaryContext),
    outputsText: serializeGitHubOutputs(summaryContext),
  };
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const options = parseCliOptionsFromEnv(env);
  const result = await runFailoverCli(options);

  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, result.outputsText, "utf8");
  }
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, result.summaryMarkdown, "utf8");
  }
  process.stdout.write(`${result.summaryMarkdown}\n`);
  if (result.budgetWarning !== undefined) {
    process.stderr.write(
      `::warning::reconcile-ci-budget-failover: ${workflowCommands.escapeData(result.budgetWarning)}\n`,
    );
  }
  for (const { code, message } of result.decision.alerts) {
    const isWarning = WARNING_ANNOTATION_CODES.has(code);
    if (isWarning || result.decision.failClosed) {
      process.stderr.write(
        `::${isWarning ? "warning" : "error"}::reconcile-ci-budget-failover: ${workflowCommands.escapeData(message)}\n`,
      );
    }
  }
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `::error::reconcile-ci-budget-failover: ${workflowCommands.escapeData(message)}\n`,
      );
      process.exitCode = 1;
    });
}
