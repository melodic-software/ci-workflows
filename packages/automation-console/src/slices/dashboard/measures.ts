import type { DashboardViewModel as Model } from "./dashboard-model.ts";
import { repositorySpans } from "./evidence.ts";
import { formatDurationMs as duration } from "./formatters.ts";
import { type Query, target } from "./query.ts";
import { badge, type Listing } from "./records.ts";
import { formatUsd as usd } from "./spend-renderer.ts";
import { inScope, issueCount, shortName } from "./work.ts";

export function targets(vm: Model): Listing {
  const score = vm.dodScorecard;
  return {
    columns: ["Measure", "Result", "Current", "Target"],
    filter: "Result",
    note: `${score.failedCount} failed · ${score.pendingCount} pending · ${score.totalCount} targets`,
    rows: score.items.map((t) => ({
      id: t.id,
      cells: [t.label, badge(t.status, t.tone), t.currentValue, t.target],
      filter: t.status,
      fields: {
        Measure: t.label,
        Current: t.currentValue,
        Target: t.target,
        Evidence: t.detail,
      },
    })),
  };
}
export function activity(vm: Model, q: Query): Listing {
  if (q.repo) {
    const config = vm.repoConventions.find((c) => c.repository === q.repo);
    const spans = repositorySpans(vm, q.repo);
    const ids = [
      ...new Set([
        ...(config?.enabledStages ?? []),
        ...(config?.disabledStages ?? []),
        ...spans.map((s) => s.stage),
      ]),
    ];
    return {
      columns: ["Stage", "Configuration", "Spans", "Latest span"],
      filter: "Configuration",
      note: "Only spans attributed to this repository are counted. Configuration does not grant permission.",
      empty: "No stages reported for this repository.",
      rows: ids.map((id) => {
        const matches = spans.filter((s) => s.stage === id);
        const latest =
          matches
            .map((s) => s.recordedAt)
            .sort()
            .at(-1) ?? "Unknown";
        const status = config?.enabledStages.includes(id)
          ? "Enabled"
          : config?.disabledStages.includes(id)
            ? "Disabled"
            : "Unknown";
        return {
          id,
          filter: status,
          cells: [id, status, matches.length, latest],
          fields: {
            Stage: id,
            Mode: config?.executionMode ?? "Unknown",
            Runner: config?.runnerDefault ?? "Unknown",
            Reviewers: config?.configuredReviewers.join(", ") || "None",
          },
          links: `<a href="${target(q, "traces", { q: id })}">Search traces</a>`,
        };
      }),
    };
  }
  return {
    columns: ["Stage", "Spans", "Succeeded", "Failed", "Skipped", "P90"],
    note: "P90 is the 90th percentile of reported durations.",
    rows: vm.stages.map((s) => ({
      id: s.id,
      cells: [
        s.label,
        s.spanCount,
        s.successCount,
        s.failureCount ? badge(s.failureCount, "danger") : 0,
        s.skipCount,
        duration(s.p90DurationMs),
      ],
      fields: {
        Stage: s.id,
        Workflow: s.workflowLane,
        Signal: s.fleetSignal,
        Cancelled: s.cancelledCount,
        Average: duration(s.avgDurationMs),
        P90: duration(s.p90DurationMs),
      },
      links: `<a href="${target(q, "traces", { q: s.id })}">Search traces</a>`,
    })),
  };
}
export function metrics(vm: Model, q: Query): Listing {
  const repo = vm.snapshot.status.repositories.find(
    (r) => r.repository === q.repo,
  );
  if (repo) {
    const values: Record<string, string | number> = {
      "Open PRs": repo.prCount,
      "Ready PRs": repo.readyCount,
      "Waiting PRs": repo.waitingCount,
      "Blocked PRs": repo.blockedCount,
      "CI regressions": repo.ciRegressions.length,
      "Ready issues": issueCount(repo),
      "PR limit": `${repo.maxConcurrent}${repo.defaultLimit ? " (default)" : ""}`,
      "Claimed / available": "Unknown",
      "Oldest PR": duration(repo.oldestPrAgeMs ?? null),
    };
    return {
      columns: ["Metric", "Value"],
      rows: Object.entries(values).map(([id, value]) => ({
        id,
        cells: [id, value],
        fields: { Metric: id, Value: value, Observed: repo.observedAt },
      })),
    };
  }
  return {
    columns: ["Metric", "Current", "Details"],
    rows: vm.kpiCards.map((k) => ({
      id: k.id,
      cells: [k.label, k.primaryValue, k.detail],
      fields: {
        Measure: k.id,
        Current: k.primaryValue,
        Details: k.detail,
        Observed: vm.observedAt,
      },
    })),
  };
}
export function limits(vm: Model, q: Query): Listing {
  const waste = vm.wasteSummary;
  const entries = Object.entries(waste.maxTurnsByRepo ?? {})
    .filter(([k]) => inScope(q, k))
    .sort((a, b) => b[1].costUsd - a[1].costUsd);
  return {
    columns: ["Repository", "Runs at limit", "Cost (USD)"],
    note: q.repo
      ? "Only runs attributed to this repository."
      : `${waste.maxTurnsCount} runs reached the turn limit · ${usd(waste.maxTurnsCostUsd)} of ${usd(waste.failedRunCostUsd)} in failed runs`,
    empty: "No turn-limit breakdown available for this scope.",
    rows: entries.map(([id, item]) => ({
      id,
      cells: [shortName(vm, id), item.count, usd(item.costUsd)],
      fields: { Repository: id, Runs: item.count, "Cost (USD)": item.costUsd },
    })),
  };
}
export function workflows(vm: Model): Listing {
  const spend = vm.spendBreakdown;
  return {
    columns: [
      "Workflow",
      "Category",
      "Runs",
      "Failed",
      "At limit",
      "Cost (USD)",
    ],
    filter: "Category",
    group: "Activity",
    note:
      usd(spend.totalCostUsd) +
      " in reported usage. Select a workflow for token counts.",
    rows: [...spend.spendByLane]
      .sort((a, b) => b.costUsd - a.costUsd || b.runs - a.runs)
      .map((l) => ({
        id: l.lane,
        filter: l.category === "automation" ? "Automation" : l.category,
        group: l.costUsd > 0 ? "With cost" : "No cost reported",
        cells: [
          l.lane,
          l.category === "automation" ? "Automation" : l.category,
          l.runs,
          l.failedRuns,
          l.maxTurnsCount,
          usd(l.costUsd),
        ],
        fields: {
          Workflow: l.lane,
          "Input tokens": l.inputTokens,
          "Output tokens": l.outputTokens,
          "Cache reads": l.cacheReadTokens,
          "Cache writes": l.cacheCreationTokens,
          "Cost (USD)": l.costUsd,
        },
      })),
  };
}
export function costBy(vm: Model, q: Query): Listing {
  const spend = vm.spendBreakdown;
  const isModel = q.view === "models";
  const label = isModel ? "Model" : "Credential";
  const data = isModel ? spend.spendByModel : spend.spendByCredential;
  return {
    columns: [label, "Runs", "Cost (USD)"],
    note: `${usd(spend.totalCostUsd)} in reported usage across all repositories.`,
    rows: Object.entries(data)
      .sort((a, b) => b[1].costUsd - a[1].costUsd)
      .map(([id, v]) => ({
        id,
        cells: [id, v.runs, usd(v.costUsd)],
        fields: {
          [label]: id,
          Runs: v.runs,
          "Cost (USD)": v.costUsd,
          ...(isModel
            ? {}
            : { Handoffs: spend.spendByCredential[id]?.handoffs ?? "Unknown" }),
        },
      })),
  };
}
