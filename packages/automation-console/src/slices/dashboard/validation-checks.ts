/**
 * Pure live validation and collector health check builder for the dashboard slice.
 * Zero I/O. Surfaces auth source, discovery status, rate-limit budget, cycle health,
 * `automation.json` convention validity, and PR staleness checks.
 */

import {
  formatDurationMs,
  formatPercent,
  type MetricTone,
  type NormalizedDashboardSnapshot,
  type ValidationCheckItem,
} from "./formatters.ts";

const PR_AGE_WARN_MS = 86_400_000;
const PR_AGE_FAIL_MS = 259_200_000;

function checkTone(status: ValidationCheckItem["status"]): MetricTone {
  if (status === "pass") return "ok";
  if (status === "warn") return "warn";
  if (status === "fail") return "danger";
  return "neutral";
}

function makeCheck(
  id: string,
  label: string,
  status: ValidationCheckItem["status"],
  value: string,
  detail: string,
): ValidationCheckItem {
  return Object.freeze({
    id,
    label,
    status,
    tone: checkTone(status),
    value,
    detail,
  });
}

/**
 * Build deterministic validation and health checks from the normalized dashboard snapshot.
 */
export function buildValidationChecks(
  snapshot: NormalizedDashboardSnapshot,
): readonly ValidationCheckItem[] {
  const { status, bottlenecks, traces, budget, collector, repoConventions } =
    snapshot;

  const tokenSource = collector?.tokenSource ?? null;
  const authCheck =
    tokenSource === null
      ? makeCheck(
          "auth-token",
          "GitHub Auth",
          "info",
          "offline",
          "Static snapshot input (no live API polling)",
        )
      : tokenSource === "token-cmd-failed"
        ? makeCheck(
            "auth-token",
            "GitHub Auth",
            "fail",
            "token-cmd-failed",
            "Explicit --token-cmd failed to produce a valid token",
          )
        : tokenSource === "unauthenticated"
          ? makeCheck(
              "auth-token",
              "GitHub Auth",
              "warn",
              "unauthenticated",
              "Unauthenticated mode (60 req/hr limit); configure --token-cmd or GH_TOKEN",
            )
          : makeCheck(
              "auth-token",
              "GitHub Auth",
              "pass",
              tokenSource,
              "Authentication available through the configured provider",
            );

  const discoveryMode = collector?.discoveryMode ?? "offline";
  const errorCount = collector?.errors.length ?? 0;
  const cycleCount = collector?.cycleCount ?? 0;
  const isInitializing =
    collector !== null && discoveryMode !== "offline" && cycleCount === 0;
  const orgLabel = collector?.org ? `org:${collector.org}` : discoveryMode;
  const withConfig = repoConventions.filter(
    (c) => c.hasAutomationConfig,
  ).length;
  const discoveryStatus: ValidationCheckItem["status"] =
    status.summary.repoCount > 0 ? "pass" : "info";
  const discoveryCheck = makeCheck(
    "repo-discovery",
    "Repo Discovery",
    discoveryStatus,
    `${status.summary.repoCount} repos (${orgLabel})`,
    withConfig > 0
      ? `${withConfig} repo(s) with automation.json conventions loaded`
      : status.summary.repoCount > 0
        ? "Repositories monitored (no automation.json conventions attached)"
        : isInitializing
          ? "Initializing cycle #1... discovering monitored repositories"
          : "No repositories discovered or configured yet",
  );

  let rateCheck: ValidationCheckItem;
  if (!budget) {
    rateCheck = makeCheck(
      "rate-limit",
      "Rate-Limit Budget",
      "info",
      "offline",
      "No live GitHub API budget telemetry attached",
    );
  } else if (
    budget.limit !== null &&
    budget.limit > 0 &&
    budget.remaining !== null
  ) {
    const headroom = Math.max(0, Math.min(1, budget.remaining / budget.limit));
    const totalCalls = budget.requestsSent + budget.notModifiedHits;
    const cacheRate = totalCalls > 0 ? budget.notModifiedHits / totalCalls : 0;
    const rateStatus: ValidationCheckItem["status"] =
      headroom < 0.15 ? "fail" : headroom < 0.35 ? "warn" : "pass";
    rateCheck = makeCheck(
      "rate-limit",
      "Rate-Limit Budget",
      rateStatus,
      `${budget.remaining}/${budget.limit} (${formatPercent(headroom)})`,
      `ETag 304 hit rate ${formatPercent(cacheRate)} (${budget.notModifiedHits}/${totalCalls} calls), reset ${budget.resetAtIso ?? "n/a"}`,
    );
  } else {
    rateCheck = makeCheck(
      "rate-limit",
      "Rate-Limit Budget",
      "info",
      `${budget.requestsSent} reqs / ${budget.notModifiedHits} 304s`,
      "Live client active; awaiting x-ratelimit headers from GitHub API",
    );
  }

  const collectorCheck =
    errorCount > 0
      ? makeCheck(
          "collector-health",
          "Collector Cycle",
          "fail",
          `${errorCount} error(s)`,
          collector?.errors
            .slice(0, 2)
            .map((e) => `${e.repository}: ${e.message}`)
            .join("; ") ?? "Cycle error",
        )
      : cycleCount > 0
        ? makeCheck(
            "collector-health",
            "Collector Cycle",
            "pass",
            `cycle #${cycleCount}`,
            collector?.pollIntervalMs
              ? `Polling every ${Math.round(collector.pollIntervalMs / 1000)}s with zero errors`
              : "Zero collector errors",
          )
        : isInitializing
          ? makeCheck(
              "collector-health",
              "Collector Cycle",
              "info",
              "Initializing cycle #1...",
              "First collection in progress. Refresh to see results.",
            )
          : makeCheck(
              "collector-health",
              "Collector Cycle",
              "info",
              "static",
              "Rendered from static input snapshot",
            );

  const invalidConventions = repoConventions.filter(
    (c) => c.hasAutomationConfig && !c.configValid,
  );
  const validConventions = repoConventions.filter(
    (c) => c.hasAutomationConfig && c.configValid,
  );
  const configCheck =
    repoConventions.length === 0
      ? makeCheck(
          "config-conventions",
          "automation.json Schema",
          "info",
          "No data yet",
          "No repository convention files inspected yet",
        )
      : withConfig === 0
        ? makeCheck(
            "config-conventions",
            "automation.json Schema",
            "info",
            `0/${repoConventions.length} configured`,
            "No automation.json files present in monitored repositories",
          )
        : invalidConventions.length > 0
          ? makeCheck(
              "config-conventions",
              "automation.json Schema",
              "warn",
              `${validConventions.length}/${withConfig} valid`,
              `${invalidConventions.length} divergent/invalid config(s) loaded via lenient fallback`,
            )
          : makeCheck(
              "config-conventions",
              "automation.json Schema",
              "pass",
              `${validConventions.length}/${withConfig} valid`,
              `All ${validConventions.length} discovered automation.json config(s) passed schema validation`,
            );

  let oldestAgeMs: number | null = null;
  let totalStalePrs = 0;
  for (const repo of status.repositories) {
    if (
      typeof repo.oldestPrAgeMs === "number" &&
      Number.isFinite(repo.oldestPrAgeMs)
    ) {
      if (oldestAgeMs === null || repo.oldestPrAgeMs > oldestAgeMs) {
        oldestAgeMs = repo.oldestPrAgeMs;
      }
    }
    totalStalePrs += repo.stalePrCount ?? 0;
  }
  const prAgeCheck =
    oldestAgeMs === null
      ? makeCheck(
          "pr-age",
          "Open PR Age",
          status.summary.totalPrs === 0 ? "pass" : "info",
          status.summary.totalPrs === 0 ? "0 open PRs" : "No timestamps",
          status.summary.totalPrs === 0
            ? "No aging pull requests in queue"
            : "PR timestamps not attached to snapshot",
        )
      : oldestAgeMs >= PR_AGE_FAIL_MS
        ? makeCheck(
            "pr-age",
            "Open PR Age",
            "fail",
            `oldest ${formatDurationMs(oldestAgeMs)}`,
            `${totalStalePrs} stale PR(s) open over 24h (critical threshold 72h exceeded)`,
          )
        : oldestAgeMs >= PR_AGE_WARN_MS
          ? makeCheck(
              "pr-age",
              "Open PR Age",
              "warn",
              `oldest ${formatDurationMs(oldestAgeMs)}`,
              `${totalStalePrs} stale PR(s) open over 24h`,
            )
          : makeCheck(
              "pr-age",
              "Open PR Age",
              "pass",
              `oldest ${formatDurationMs(oldestAgeMs)}`,
              `All ${status.summary.totalPrs} open PR(s) within 24h age threshold`,
            );

  const totalSpans = traces.traces.reduce(
    (sum, tr) => sum + tr.spans.length,
    0,
  );
  const totalRuns = bottlenecks.kpiRollup.workflowSkipRepeat.totalRuns;
  const totalMerges = bottlenecks.kpiRollup.autonomousMerge.totalMerges;
  const telemetryCheck =
    totalSpans > 0
      ? makeCheck(
          "telemetry-freshness",
          "Telemetry coverage",
          "pass",
          `${traces.traces.length} traces / ${totalSpans} spans`,
          `${totalRuns} workflow runs, ${totalMerges} merged PRs tracked`,
        )
      : totalRuns > 0 || totalMerges > 0
        ? makeCheck(
            "telemetry-freshness",
            "Telemetry coverage",
            "pass",
            `${totalRuns} runs / ${totalMerges} merges`,
            "KPI telemetry available (0 correlated trace spans yet)",
          )
        : makeCheck(
            "telemetry-freshness",
            "Telemetry coverage",
            "info",
            "No spans yet",
            "Awaiting workflow runs, OTel artifacts, or --telemetry JSONL",
          );

  const demotedRepos = status.repositories.filter(
    (repo) => (repo.unattendedMergeDemotions?.length ?? 0) > 0,
  );
  const demotionCheck =
    !demotedRepos.length &&
    (errorCount ||
      status.repositories.some(
        (r) => r.stale || r.gaps?.some((g) => g.source === "Issues"),
      ))
      ? makeCheck(
          "unattended-merge",
          "Unattended Merge",
          "info",
          "Unknown",
          "Issue coverage is incomplete",
        )
      : status.summary.repoCount === 0
        ? makeCheck(
            "unattended-merge",
            "Unattended Merge",
            "info",
            "No repos",
            "No monitored repositories attached yet",
          )
        : demotedRepos.length > 0
          ? makeCheck(
              "unattended-merge",
              "Unattended Merge",
              "warn",
              `${demotedRepos.length} repo(s) demoted`,
              demotedRepos
                .slice(0, 3)
                .map(
                  (r) =>
                    `${r.repository} (${(r.unattendedMergeDemotions ?? [])
                      .slice(0, 3)
                      .map((d) => `#${d.number}`)
                      .join(", ")})`,
                )
                .join("; "),
            )
          : makeCheck(
              "unattended-merge",
              "Unattended Merge",
              "pass",
              "No demotions observed",
              `0 open demotion records across ${status.summary.repoCount} repos`,
            );

  return Object.freeze([
    authCheck,
    discoveryCheck,
    rateCheck,
    collectorCheck,
    configCheck,
    demotionCheck,
    prAgeCheck,
    telemetryCheck,
  ]);
}
