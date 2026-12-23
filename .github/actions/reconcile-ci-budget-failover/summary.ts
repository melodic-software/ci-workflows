import {
  type FailoverDecision,
  PROTECTED_HOSTED_ROLE_VARIABLES,
  type RequeuePlan,
} from "./types.ts";

export interface SummaryContext {
  readonly decision: FailoverDecision;
  readonly requeuePlan: RequeuePlan;
  readonly dryRun: boolean;
  readonly appliedPatchCount: number;
  readonly dispatchedRequeueCount: number;
}

function formatOptionalCurrency(value: number | null): string {
  return value === null ? "unavailable" : `$${value.toFixed(2)}`;
}

function formatOptionalPercent(value: number | null): string {
  return value === null ? "unavailable" : `${value.toFixed(2)}%`;
}

export function renderFailoverStepSummary(context: SummaryContext): string {
  const { decision, requeuePlan, dryRun } = context;
  const modeLabel = dryRun ? "dry-run (no writes)" : "live";
  const lines: string[] = [
    "### CI Budget Failover Evaluation",
    "",
    `- **Mode**: \`${modeLabel}\``,
    `- **Transition**: \`${decision.previousTierId}\` -> \`${decision.nextTierId}\` (${decision.nextTierDisplayName})`,
    `- **Reason**: \`${decision.reason}\``,
    `- **Private Spend**: ${formatOptionalCurrency(decision.metrics.privateSpendUsd)} (${formatOptionalPercent(decision.metrics.utilizationPercent)})`,
    `- **Projected 30-Day Spend**: ${formatOptionalCurrency(decision.metrics.projected30DaySpendUsd)}`,
    `- **Protected Deploy Reserve**: $${decision.metrics.protectedReserveUsd.toFixed(2)}`,
    `- **Protected Hosted Roles Untouched**: ${PROTECTED_HOSTED_ROLE_VARIABLES.map((name) => `\`${name}\``).join(", ")}`,
    `- **Spillover Patches**: ${decision.patches.length} planned (${context.appliedPatchCount} applied)`,
    `- **Fresh-Event Requeues**: ${requeuePlan.dispatches.length} planned (${context.dispatchedRequeueCount} dispatched)`,
  ];

  if (decision.patches.length > 0) {
    lines.push("", "#### Planned Spillover Variable Patches", "");
    lines.push("| Variable | Previous | Next |");
    lines.push("| --- | --- | --- |");
    for (const patch of decision.patches) {
      lines.push(
        `| \`${patch.variable}\` | \`${patch.previousValue || "(unset)"}\` | \`${patch.nextValue}\` |`,
      );
    }
  }

  if (decision.alerts.length > 0) {
    lines.push("", "#### Alerts", "");
    for (const alert of decision.alerts) {
      lines.push(
        `- **[${alert.severity.toUpperCase()}]** \`${alert.code}\`: ${alert.message}`,
      );
    }
  }

  if (requeuePlan.dispatches.length > 0) {
    lines.push("", "#### Fresh-Event `workflow_dispatch` Requeues", "");
    for (const item of requeuePlan.dispatches) {
      lines.push(
        `- \`${item.repo}\` workflow \`${String(item.workflowId)}\` on \`${item.ref}\` (source run \`${item.sourceRunId}\`, key \`${item.key}\`)`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatOutputLine(name: string, value: string): string {
  const safe = value.replaceAll(/\r?\n/gu, " ");
  return `${name}=${safe}\n`;
}

export function serializeGitHubOutputs(context: SummaryContext): string {
  const { decision, requeuePlan, dryRun } = context;
  const payload = JSON.stringify({
    dryRun,
    decision,
    requeuePlan,
    appliedPatchCount: context.appliedPatchCount,
    dispatchedRequeueCount: context.dispatchedRequeueCount,
  });

  return [
    formatOutputLine("previous-tier", decision.previousTierId),
    formatOutputLine("next-tier", decision.nextTierId),
    formatOutputLine("changed", String(decision.changed)),
    formatOutputLine("dry-run", String(dryRun)),
    formatOutputLine("reason", decision.reason),
    formatOutputLine(
      "private-spend-usd",
      decision.metrics.privateSpendUsd === null
        ? ""
        : String(decision.metrics.privateSpendUsd),
    ),
    formatOutputLine(
      "utilization-percent",
      decision.metrics.utilizationPercent === null
        ? ""
        : String(decision.metrics.utilizationPercent),
    ),
    formatOutputLine(
      "projected-30d-usd",
      decision.metrics.projected30DaySpendUsd === null
        ? ""
        : String(decision.metrics.projected30DaySpendUsd),
    ),
    formatOutputLine("patch-count", String(decision.patches.length)),
    formatOutputLine("alert-count", String(decision.alerts.length)),
    formatOutputLine("requeue-count", String(requeuePlan.dispatches.length)),
    formatOutputLine("decision-json", payload),
  ].join("");
}
