import { compareCodeUnits } from "#automation-core/types";

import { isPrivateLog, MS_PER_UTC_DAY, ROLLING_WINDOW_MAX_DAYS } from "./billing.ts";
import { type BudgetForecast, projectMonthSpend } from "./budget-forecast.ts";
import {
  type BillingSnapshot,
  type BillingSummary,
  type DatedSpend,
  type FailoverDecision,
  type PolicyProvenance,
  PROTECTED_HOSTED_ROLE_VARIABLES,
  type RepositoryOverrideDecision,
  type RequeuePlan,
} from "./types.ts";

interface SpendReport {
  readonly forecast: BudgetForecast;
  readonly billing: BillingSnapshot;
  readonly utcNow: Date;
  readonly callingRepositoryVisibility: string | undefined;
}

export interface SummaryContext {
  readonly spendReport?: SpendReport | undefined;
  readonly decision: FailoverDecision;
  readonly requeuePlan: RequeuePlan;
  readonly dryRun: boolean;
  readonly appliedPatchCount: number;
  readonly dispatchedRequeueCount: number;
  readonly policyProvenance?: PolicyProvenance | undefined;
  readonly repositoryOverrideDecisions?: readonly RepositoryOverrideDecision[] | undefined;
  readonly orgApplyError?: string | undefined;
  readonly targetScope?: string | undefined;
  readonly cleanedCanaryVariables?: readonly string[] | undefined;
}

function formatOptionalCurrency(value: number | null): string {
  return value === null ? "unavailable" : `$${value.toFixed(2)}`;
}

function formatOptionalPercent(value: number | null): string {
  return value === null ? "unavailable" : `${value.toFixed(2)}%`;
}

function appendDetailSections(
  lines: string[],
  decision: FailoverDecision,
  requeuePlan: RequeuePlan,
): void {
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
      lines.push(`- **[${alert.severity.toUpperCase()}]** \`${alert.code}\`: ${alert.message}`);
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
}

function sanitizeMarkdownCell(value: string): string {
  return value.replaceAll(/\r?\n/gu, " ").replaceAll("|", "/").replaceAll("`", "'").trim();
}

function formatOverrideStatus(item: RepositoryOverrideDecision): string {
  const baseReason = sanitizeMarkdownCell(item.reason);
  if (item.failClosed) {
    const detail = sanitizeMarkdownCell(item.errorMessage ?? "error");
    return `fail-closed: ${detail}`;
  }
  if (item.errorMessage !== undefined) {
    return `${baseReason}; ${sanitizeMarkdownCell(item.errorMessage)}`;
  }
  if (item.cleanedVariables !== undefined && item.cleanedVariables.length > 0) {
    return `${baseReason}; cleaned ${item.cleanedVariables.length} variable(s)`;
  }
  return baseReason;
}

function appendRepositoryOverrideSection(
  lines: string[],
  overrides: readonly RepositoryOverrideDecision[] | undefined,
): void {
  if (overrides === undefined || overrides.length === 0) {
    return;
  }
  lines.push("", "#### Repository Routing Overrides", "");
  lines.push("| Repository | Strategy | Transition | Patches | Status |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const item of overrides) {
    const repo = sanitizeMarkdownCell(item.repository);
    const prev = sanitizeMarkdownCell(item.previousTierId);
    const next = sanitizeMarkdownCell(item.nextTierId);
    const status = formatOverrideStatus(item);
    lines.push(
      `| \`${repo}\` | \`${item.strategy}\` | \`${prev}\` -> \`${next}\` | ${item.patches.length} (${item.appliedPatchCount} applied) | ${status} |`,
    );
  }
}

function appendRepositorySpendTable(
  lines: string[],
  { spendByRepository, privateSpendUsd }: BillingSummary,
  utcNow: Date,
): void {
  const rows = Object.entries(spendByRepository).sort(
    ([leftName, left], [rightName, right]) => right - left || compareCodeUnits(leftName, rightName),
  );
  lines.push("", "#### Spend by Repository", "");
  lines.push("| Repository | Spend | Share of Spend | Projected Month |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const [repository, spendUsd] of rows) {
    const sharePercent = privateSpendUsd > 0 ? (spendUsd / privateSpendUsd) * 100 : 0;
    lines.push(
      `| \`${sanitizeMarkdownCell(repository)}\` | ${formatOptionalCurrency(spendUsd)} | ${formatOptionalPercent(sharePercent)} | ${formatOptionalCurrency(projectMonthSpend(spendUsd, utcNow))} |`,
    );
  }
}

function appendDailySpendTable(
  lines: string[],
  datedSpend: readonly DatedSpend[],
  utcNow: Date,
): void {
  if (datedSpend.length === 0) {
    return;
  }
  const spendByDay = new Map<number, number>();
  for (const { dayIndex, spendUsd } of datedSpend) {
    spendByDay.set(dayIndex, (spendByDay.get(dayIndex) ?? 0) + spendUsd);
  }
  const todayIndex = Math.floor(utcNow.getTime() / MS_PER_UTC_DAY);
  const dayCount = Math.min(ROLLING_WINDOW_MAX_DAYS, utcNow.getUTCDate());
  lines.push("", "#### Spend by Day", "", "| Day (UTC) | Spend |", "| --- | ---: |");
  for (let dayIndex = todayIndex - dayCount + 1; dayIndex <= todayIndex; dayIndex += 1) {
    const day = new Date(dayIndex * MS_PER_UTC_DAY).toISOString().slice(0, 10);
    const spendUsd = spendByDay.get(dayIndex);
    lines.push(`| ${day} | ${spendUsd === undefined ? "no data" : `$${spendUsd.toFixed(2)}`} |`);
  }
}

function appendSpendTables(lines: string[], spendReport: SpendReport | undefined): void {
  if (!spendReport?.billing.ok) {
    return;
  }
  const { billing, utcNow, callingRepositoryVisibility } = spendReport;
  if (Object.keys(billing.summary.spendByRepository).length === 0) {
    return;
  }
  if (!isPrivateLog(callingRepositoryVisibility)) {
    lines.push("", "Spend by repository and by day is only shown in a private repository.");
    return;
  }
  appendRepositorySpendTable(lines, billing.summary, utcNow);
  appendDailySpendTable(lines, billing.summary.datedSpend, utcNow);
}

export function renderFailoverStepSummary(context: SummaryContext): string {
  const { decision, requeuePlan, dryRun, spendReport } = context;
  const modeLabel = dryRun ? "dry-run (no writes)" : "live";
  const lines: string[] = [
    "### CI Budget Failover Evaluation",
    "",
    ...(spendReport === undefined ? [] : [`**${spendReport.forecast.sentence}**`, ""]),
    `- **Mode**: \`${modeLabel}\``,
  ];

  if (context.targetScope !== undefined) {
    lines.push(`- **Target Scope**: \`${context.targetScope}\``);
  }

  if (context.policyProvenance !== undefined) {
    const safePolicyPath = sanitizeMarkdownCell(context.policyProvenance.policyPath);
    lines.push(
      `- **Policy**: \`${context.policyProvenance.source}\` (\`${safePolicyPath}\`, \`sha256:${context.policyProvenance.sha256}\`)`,
    );
  }

  lines.push(
    `- **Transition**: \`${decision.previousTierId}\` -> \`${decision.nextTierId}\` (${decision.nextTierDisplayName})`,
    `- **Reason**: \`${decision.reason}\``,
    `- **Private Spend**: ${formatOptionalCurrency(decision.metrics.privateSpendUsd)} (${formatOptionalPercent(decision.metrics.utilizationPercent)})`,
    `- **Projected 30-Day Spend**: ${formatOptionalCurrency(decision.metrics.projected30DaySpendUsd)}`,
    ...(decision.metrics.rolling7DayProjected30DaySpendUsd !== undefined &&
    decision.metrics.rolling7DayProjected30DaySpendUsd !== null
      ? [
          `- **Rolling 7-Day Projected 30-Day Spend (MTD-bounded)**: ${formatOptionalCurrency(decision.metrics.rolling7DayProjected30DaySpendUsd)} (${formatOptionalCurrency(decision.metrics.rolling7DaySpendUsd ?? null)} over ${decision.metrics.rolling7DayWindowDays ?? 7}d)`,
        ]
      : []),
    `- **Protected Deploy Reserve**: $${decision.metrics.protectedReserveUsd.toFixed(2)}`,
  );

  if (decision.metrics.overflowSpendUsd !== null) {
    lines.push(`- **Overflow Spend**: $${decision.metrics.overflowSpendUsd.toFixed(2)}`);
  }

  lines.push(
    `- **Protected Hosted Roles Untouched**: ${PROTECTED_HOSTED_ROLE_VARIABLES.map((name) => `\`${name}\``).join(", ")}`,
    `- **Spillover Patches**: ${decision.patches.length} planned (${context.appliedPatchCount} applied)`,
    `- **Fresh-Event Requeues**: ${requeuePlan.dispatches.length} planned (${context.dispatchedRequeueCount} dispatched)`,
  );

  if (context.cleanedCanaryVariables !== undefined) {
    const cleanedLabel =
      context.cleanedCanaryVariables.length > 0
        ? context.cleanedCanaryVariables.map((name) => `\`${name}\``).join(", ")
        : "none";
    lines.push(`- **Cleaned Canary Variables**: ${cleanedLabel}`);
  }

  if (context.orgApplyError !== undefined) {
    lines.push(`- **Org Apply Error**: ${sanitizeMarkdownCell(context.orgApplyError)}`);
  }

  appendSpendTables(lines, spendReport);
  appendDetailSections(lines, decision, requeuePlan);
  appendRepositoryOverrideSection(lines, context.repositoryOverrideDecisions);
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
    ...(context.policyProvenance === undefined
      ? {}
      : { policyProvenance: context.policyProvenance }),
    ...(context.targetScope === undefined ? {} : { targetScope: context.targetScope }),
    ...(context.repositoryOverrideDecisions !== undefined &&
    context.repositoryOverrideDecisions.length > 0
      ? { repositoryOverrideDecisions: context.repositoryOverrideDecisions }
      : {}),
    ...(context.cleanedCanaryVariables === undefined
      ? {}
      : { cleanedCanaryVariables: context.cleanedCanaryVariables }),
  });

  return [
    formatOutputLine("previous-tier", decision.previousTierId),
    formatOutputLine("next-tier", decision.nextTierId),
    formatOutputLine("changed", String(decision.changed)),
    formatOutputLine("dry-run", String(dryRun)),
    formatOutputLine("reason", decision.reason),
    formatOutputLine("policy-source", context.policyProvenance?.source ?? ""),
    formatOutputLine("policy-sha256", context.policyProvenance?.sha256 ?? ""),
    formatOutputLine("private-spend-usd", String(decision.metrics.privateSpendUsd ?? "")),
    formatOutputLine("utilization-percent", String(decision.metrics.utilizationPercent ?? "")),
    formatOutputLine("projected-30d-usd", String(decision.metrics.projected30DaySpendUsd ?? "")),
    formatOutputLine(
      "rolling-7d-projected-30d-usd",
      String(decision.metrics.rolling7DayProjected30DaySpendUsd ?? ""),
    ),
    formatOutputLine("overflow-spend-usd", String(decision.metrics.overflowSpendUsd ?? "")),
    formatOutputLine("patch-count", String(decision.patches.length)),
    formatOutputLine("alert-count", String(decision.alerts.length)),
    formatOutputLine("requeue-count", String(requeuePlan.dispatches.length)),
    formatOutputLine("decision-json", payload),
  ].join("");
}
