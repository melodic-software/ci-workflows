import type {
  BottleneckFinding,
  RepoConventionSummary,
  RepoFleetStatus,
} from "../../shared/types.ts";
import type { DashboardViewModel as Model } from "./dashboard-model.ts";
import { categoryName, repositorySpans } from "./evidence.ts";
import { formatDurationMs as duration } from "./formatters.ts";
import { type Query, target } from "./query.ts";
import { badge, type Listing, type Row } from "./records.ts";
import { resolveLifecycleStageId } from "./stage-taxonomy.ts";

export function inScope(q: Query, repo?: string) {
  return !q.repo || repo === q.repo;
}
export function shortName(vm: Model, repo: string) {
  const leaf = repo.split("/").at(-1) ?? repo;
  return vm.snapshot.status.repositories.some(
    (r) => r.repository !== repo && r.repository.endsWith(`/${leaf}`),
  )
    ? repo
    : leaf;
}
function focus(q: Query, repo: string) {
  return q.repo
    ? ""
    : `<a href="${target(q, "overview", { repo })}">Focus repository</a>`;
}
function configType(c: RepoConventionSummary) {
  if (!c.hasAutomationConfig) return "Not configured";
  if (!c.configValid) return "Invalid";
  if (
    c.enabledStages.includes("work") ||
    c.enabledStages.includes("work-implementation")
  ) {
    return "Work configured";
  }
  if (
    c.enabledStages.length === 1 &&
    (c.enabledStages[0] === "checks" ||
      c.enabledStages[0] === "repository-checks")
  ) {
    return "Checks only";
  }
  return "Other stages";
}
export function issueCount(r: RepoFleetStatus) {
  if (r.stale) return `${r.openReadyIssues} (stale)`;
  if (r.gaps?.some((g) => g.source === "Issues"))
    return r.openReadyIssues ? `≥${r.openReadyIssues}` : "Unknown";
  return r.openReadyIssues;
}
function repoRow(vm: Model, q: Query, r: RepoFleetStatus): Row {
  const repo = r.repository,
    config = vm.repoConventions.find((c) => c.repository === repo);
  const wip = `${r.activeWipSlots}/${r.maxConcurrent}`;
  const over = r.activeWipSlots > r.maxConcurrent;
  const filters = [r.prCount ? "Open PRs" : "No PRs"];
  if (r.gaps?.length || r.stale) filters.push("Incomplete");
  if (over) filters.push("Over limit");
  if (r.blockedCount) filters.push("Blocked");
  if (r.openReadyIssues) filters.push("Ready issues");
  return {
    id: repo,
    cells: [
      shortName(vm, repo) +
        (r.stale ? " (stale)" : r.gaps?.length ? " (partial)" : ""),
      r.prCount,
      r.readyCount,
      r.waitingCount,
      r.blockedCount ? badge(r.blockedCount, "danger") : 0,
      over ? badge(wip, "warn") : wip,
      issueCount(r),
    ],
    filter: filters,
    group: config ? configType(config) : "Unknown",
    fields: {
      Repository: repo,
      "Open PRs": r.prCount,
      "Ready / waiting / blocked": `${r.readyCount} / ${r.waitingCount} / ${r.blockedCount}`,
      "PRs / limit": wip + (r.defaultLimit ? " (default limit)" : ""),
      Coverage: r.stale
        ? "Stale"
        : r.gaps?.map((g) => g.reason).join(" · ") || "No gaps reported",
      "Last complete read": r.lastSuccessAt ?? "Unknown",
      "Claimed / available": "Unknown · open PRs include drafts",
      "Ready issues": issueCount(r),
      "Next PR": r.frontierPr ? `#${r.frontierPr}` : "Not reported",
      "Oldest PR": duration(r.oldestPrAgeMs ?? null),
      "CI regressions": r.ciRegressions.join(", ") || "None",
      "Unattended merge disabled":
        r.unattendedMergeDemotions?.map((x) => `#${x.number}`).join(", ") ||
        "None",
      Observed: r.observedAt,
    },
    links:
      focus(q, repo) +
      `<a href="${target(q, "pulls", { repo })}">Pull requests</a><a href="${target(q, "configuration", { repo })}">Configuration</a><a href="${target(q, "alerts", { repo })}">Alerts</a>`,
  };
}
export function repositories(vm: Model, q: Query): Listing {
  const rows = vm.snapshot.status.repositories
    .filter((r) => inScope(q, r.repository))
    .sort(
      (a, b) =>
        b.blockedCount - a.blockedCount ||
        b.prCount - a.prCount ||
        a.repository.localeCompare(b.repository),
    );
  return {
    columns: [
      "Repository",
      "PRs",
      "Ready",
      "Wait",
      "Blocked",
      "PRs / limit",
      "Issues",
    ],
    rows: rows.map((r) => repoRow(vm, q, r)),
    filter: "Activity",
    group: "Workflow",
  };
}
function latestWork(vm: Model, repo: string) {
  const dates = repositorySpans(vm, repo)
    .filter((s) => resolveLifecycleStageId(s.stage, s.lane) === "work")
    .map((s) => s.recordedAt);
  return dates.sort().at(-1) ?? "No attributed work in this history";
}
export function configuration(vm: Model, q: Query): Listing {
  return {
    columns: ["Repository", "Config", "Workflow", "Stages", "Runner"],
    filter: "Workflow",
    group: "Enabled stage",
    note: "Configuration describes requested stages. Organization and repository permissions are not collected.",
    empty: "No configuration was reported for this scope.",
    rows: vm.repoConventions
      .filter((c) => inScope(q, c.repository))
      .map((c) => {
        const valid = c.hasAutomationConfig && c.configValid;
        const status = !c.hasAutomationConfig
          ? "Missing"
          : valid
            ? "Valid"
            : "Invalid";
        return {
          id: c.repository,
          filter: configType(c),
          group: [...c.enabledStages],
          cells: [
            shortName(vm, c.repository),
            badge(status, valid ? "ok" : "warn"),
            configType(c),
            c.enabledStages.length,
            c.runnerDefault,
          ],
          fields: {
            Repository: c.repository,
            Configuration: c.configError || status,
            "Organization switch": "Unknown",
            "Repository switch": "Unknown",
            "Eligible to run": "Unknown",
            "Last work span": latestWork(vm, c.repository),
            "Enabled stages": c.enabledStages.join(" · ") || "None",
            "Disabled stages": c.disabledStages.join(" · ") || "None",
            CONWIP: `${c.conwipEnabled ? "On" : "Off"} · low ${c.conwipLowWater ?? "n/a"} · high ${c.conwipHighWater ?? "n/a"}`,
            Adapter: c.defaultAdapter,
            Reviewers: c.configuredReviewers.join(" · ") || "None",
            Mode: c.executionMode,
            Runner: c.runnerDefault,
          },
          links:
            focus(q, c.repository) +
            `<a href="${target(q, "activity", { repo: c.repository })}">View activity</a>`,
        };
      }),
  };
}
function numberOf(a: BottleneckFinding) {
  return a.summary.match(/\bPR\s+#(\d+)\b/iu)?.[1];
}
export function alertsFor(vm: Model, q: Query) {
  const rank = { high: 0, medium: 1, low: 2 };
  return vm.snapshot.bottlenecks.bottlenecks
    .filter((a) => inScope(q, a.repository))
    .sort((a, b) => rank[a.severity] - rank[b.severity]);
}
export function alertTitle(a: BottleneckFinding) {
  const pr = numberOf(a);
  if (a.category === "draft-pr" && pr) return `Draft PR #${pr}`;
  if (
    a.category === "pr-blocker" &&
    pr &&
    a.summary.includes("blocked on ci:") &&
    /failed/iu.test(a.summary)
  )
    return `PR #${pr} failed CI`;
  if (a.category === "tokens" && a.id === "kpi-max-turns")
    return `${a.metricValue} runs reached the turn limit`;
  return a.summary.length > 90 ? `${a.summary.slice(0, 87)}…` : a.summary;
}
export function alerts(vm: Model, q: Query): Listing {
  const rows = alertsFor(vm, q);
  return {
    columns: ["Finding", "Severity", "Scope", "Category"],
    filter: "Severity",
    group: "Category",
    note:
      ["high", "medium", "low"]
        .map(
          (level) =>
            `${rows.filter((a) => a.severity === level).length} ${level}`,
        )
        .join(" · ") + (q.repo ? " · Directly attributed alerts only" : ""),
    empty: "No alerts assigned to this scope.",
    rows: rows.map((a) => {
      const repo = a.repository && a.repository !== "fleet" ? a.repository : "";
      const pr = numberOf(a);
      let links = repo ? focus(q, repo) : "";
      if (pr && repo)
        links += `<a href="${target(q, "pulls", { repo, open: `${repo}#${pr}`, q: `#${pr}` })}">Inspect PR</a>`;
      if (a.id === "kpi-max-turns")
        links += `<a href="${target(q, "limits")}">Turn limit costs</a>`;
      if (a.category === "perf-budget")
        links += `<a href="${target(q, "slow")}">Slow checks</a>`;
      return {
        id: a.id,
        cells: [
          alertTitle(a),
          badge(
            a.severity,
            a.severity === "high"
              ? "danger"
              : a.severity === "medium"
                ? "warn"
                : "neutral",
          ),
          repo ? shortName(vm, repo) : "Combined",
          categoryName(a.category),
        ],
        filter: a.severity,
        group: categoryName(a.category),
        fields: {
          Finding: a.summary,
          Scope: repo || "Combined",
          "Category ID": a.category,
          ID: a.id,
        },
        links,
      };
    }),
  };
}
export function pulls(vm: Model, q: Query): Listing {
  const rows: Row[] = [];
  const findings = alertsFor(vm, q);
  for (const r of vm.snapshot.status.repositories.filter((x) =>
    inScope(q, x.repository),
  )) {
    const repo = r.repository;
    for (const v of r.verdicts) {
      if (!v || !Number.isInteger(v.number)) continue;
      const pr = `#${v.number}`;
      const a = findings.find(
        (x) => x.repository === repo && numberOf(x) === String(v.number),
      );
      const status =
        v.status === "BLOCKED"
          ? "Blocked"
          : v.status === "READY"
            ? "Ready"
            : "Waiting";
      const reason =
        v.status === "BLOCKED"
          ? (v.reasons ?? []).join(" · ")
          : v.status === "WAITING"
            ? (v.pendingChecks ?? []).join(" · ")
            : "Ready";
      const concise =
        v.status === "BLOCKED"
          ? v.tier
          : v.status === "WAITING"
            ? v.ownerGatePending
              ? "Owner approval"
              : v.pendingChecks?.length
                ? `${v.pendingChecks.length} pending checks`
                : "Waiting"
            : "Ready";
      const tone =
        status === "Blocked" ? "danger" : status === "Ready" ? "ok" : "warn";
      rows.push({
        id: repo + pr,
        filter: status,
        group: q.repo ? (a?.severity ?? "None") : shortName(vm, repo),
        cells: [
          pr,
          badge(status, tone),
          q.repo ? concise : shortName(vm, repo),
          q.repo ? (a?.severity ?? "None") : concise,
        ],
        fields: {
          Repository: repo,
          Status: status,
          Evidence: r.stale
            ? "Stale"
            : r.gaps
                ?.filter((g) => g.pr === v.number)
                .map((g) => g.reason)
                .join(" · ") || "No gaps reported",
          Observed: r.observedAt,
          "Reported details": reason || "None reported",
          Alert: a?.summary ?? "None",
          "Head commit": v.headSha,
          "Next PR": v.number === r.frontierPr ? "Yes" : "No",
          "CI regression": r.ciRegressions.includes(v.number) ? "Yes" : "No",
        },
        links:
          focus(q, repo) +
          (a
            ? `<a href="${target(q, "alerts", { repo, open: a.id, q: a.id })}">PR alert</a>`
            : ""),
      });
    }
  }
  return {
    columns: [
      "PR",
      "Status",
      q.repo ? "Reason" : "Repository",
      q.repo ? "Alert" : "Reason",
    ],
    filter: "Status",
    group: q.repo ? "Alert" : "Repository",
    rows: rows.sort(
      (a, b) => Number(b.filter === "Blocked") - Number(a.filter === "Blocked"),
    ),
    empty: "No open PR details reported.",
  };
}
