/**
 * Pure, XSS-safe, single-file, zero-CDN HTML dashboard renderer for `factory-monitor`.
 * Zero I/O, zero external assets, zero inline scripts so strict CSP holds.
 */

import {
  buildDashboardViewModel,
  type FactoryDashboardInput,
  type FactoryDashboardOptions,
  formatDurationMs,
  type KpiCardViewModel,
  type MetricTone,
} from "./dashboard-model.ts";
import type { StageMetricsSummary } from "./stage-taxonomy.ts";
import { DASHBOARD_CSS } from "./styles.ts";
import {
  renderMeterBarSvg,
  renderSparklineSvg,
  renderStackedBarSvg,
  renderStagePipelineSvg,
} from "./svg-charts.ts";

/**
 * Escape HTML special characters (`&`, `<`, `>`, `"`, `'`) to neutralize XSS payloads.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function tonePillClass(tone: MetricTone): string {
  return `pill pill-${tone}`;
}

function renderStageCard(stage: StageMetricsSummary): string {
  const durationSummary =
    stage.p90DurationMs !== null
      ? `p90 ${formatDurationMs(stage.p90DurationMs)}`
      : "no spans";
  const statusDetail =
    stage.spanCount > 0
      ? [
          `${stage.successCount} ok`,
          `${stage.failureCount} fail`,
          ...(stage.cancelledCount > 0
            ? [`${stage.cancelledCount} cancel`]
            : []),
          `${stage.skipCount} skip`,
        ].join(" / ")
      : "idle";
  const spark = renderSparklineSvg(stage.durationsMs, {
    width: 140,
    height: 24,
    tone: stage.tone,
    ariaLabel: `${stage.id} duration trend`,
  });

  return `<article class="stage-card tone-${escapeHtml(stage.tone)}" data-stage="${escapeHtml(stage.id)}">
    <div class="stage-head">
      <span class="stage-name">${escapeHtml(stage.label)}</span>
      <span class="stage-step">#${escapeHtml(stage.order)}</span>
    </div>
    <code class="stage-lane">${escapeHtml(stage.workflowLane)}</code>
    <div class="stage-metric">${escapeHtml(stage.spanCount)} spans (${escapeHtml(durationSummary)})</div>
    <div class="stage-sub">${escapeHtml(statusDetail)}</div>
    <div class="stage-sub">${escapeHtml(stage.fleetSignal)}</div>
    ${spark}
  </article>`;
}

function renderKpiCard(card: KpiCardViewModel): string {
  const vizParts: string[] = [];
  if (card.stackedSegments) {
    vizParts.push(
      renderStackedBarSvg(card.stackedSegments, {
        ariaLabel: `${card.label} distribution`,
      }),
    );
  } else if (card.ratio !== null) {
    vizParts.push(
      renderMeterBarSvg(card.ratio, {
        tone: card.tone,
        ariaLabel: `${card.label} meter`,
      }),
    );
  }
  if (card.sparkline.length >= 2) {
    vizParts.push(
      renderSparklineSvg(card.sparkline, {
        tone: card.tone,
        ariaLabel: `${card.label} trend`,
      }),
    );
  }

  return `<article class="kpi-card" data-kpi="${escapeHtml(card.id)}">
    <div class="kpi-label">
      <span>${escapeHtml(card.label)}</span>
      <span class="${tonePillClass(card.tone)}">${escapeHtml(card.tone)}</span>
    </div>
    <div class="kpi-value">${escapeHtml(card.primaryValue)}</div>
    <div class="kpi-detail">${escapeHtml(card.detail)}</div>
    ${vizParts.length > 0 ? `<div class="kpi-viz">${vizParts.join("")}</div>` : ""}
  </article>`;
}

/**
 * Render a self-contained, zero-CDN, XSS-safe HTML dashboard from a canonical factory-monitor snapshot or KPI rollup.
 */
export function renderFactoryDashboardHtml(
  snapshot: FactoryDashboardInput,
  options: FactoryDashboardOptions = {},
): string {
  const vm = buildDashboardViewModel(snapshot, options);
  const { status, bottlenecks, traces, worktrees } = vm.snapshot;

  const stageCardsHtml = vm.stages.map(renderStageCard).join("\n");
  const stageChartSvg = renderStagePipelineSvg(vm.stages);
  const kpiCardsHtml = vm.kpiCards.map(renderKpiCard).join("\n");

  const repoRows = status.repositories
    .map((repo) => {
      const frontier =
        repo.frontierPr === null ? "clear" : `#${escapeHtml(repo.frontierPr)}`;
      return `<tr><td>${escapeHtml(repo.repository)}</td><td>${escapeHtml(repo.prCount)}</td><td>${frontier}</td><td>${escapeHtml(repo.readyCount)} / ${escapeHtml(repo.waitingCount)} / ${escapeHtml(repo.blockedCount)}</td><td>${escapeHtml(repo.ciRegressions.length)}</td><td>${escapeHtml(repo.activeWipSlots)}/${escapeHtml(repo.maxConcurrent)}</td><td>${escapeHtml(repo.openReadyIssues)}</td></tr>`;
    })
    .join("");

  const bottleneckRows = bottlenecks.bottlenecks
    .map((item) => {
      const sevTone: MetricTone =
        item.severity === "high"
          ? "danger"
          : item.severity === "medium"
            ? "warn"
            : "neutral";
      return `<tr><td><span class="${tonePillClass(sevTone)}">${escapeHtml(item.severity)}</span></td><td><code>${escapeHtml(item.category)}</code></td><td>${escapeHtml(item.repository ?? "fleet")}</td><td>${escapeHtml(item.summary)}</td></tr>`;
    })
    .join("");

  const traceRows = traces.traces
    .flatMap((tr) =>
      tr.spans.map((sp) => {
        const entity =
          tr.entityKind && tr.entityId
            ? `${tr.entityKind}#${tr.entityId}`
            : "n/a";
        const dur =
          sp.durationMs === null ? "n/a" : formatDurationMs(sp.durationMs);
        return `<tr><td><code>${escapeHtml(tr.traceId.slice(0, 12))}</code></td><td>${escapeHtml(entity)}</td><td><code>${escapeHtml(sp.stage || "-")}</code></td><td>${escapeHtml(sp.name)}</td><td>${escapeHtml(sp.status)}</td><td>${escapeHtml(dur)}</td></tr>`;
      }),
    )
    .join("");

  const worktreeRows = (worktrees?.entries ?? [])
    .map(
      (wt) =>
        `<tr><td><code>${escapeHtml(wt.path)}</code></td><td>${escapeHtml(wt.branch)}</td><td>${wt.dirty ? "yes" : "no"}</td><td>${wt.stale ? "yes" : "no"}</td><td>${escapeHtml(wt.reasons.join("; ") || "clean")}</td></tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en" data-theme="${escapeHtml(vm.theme)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(vm.title)}</title>
  <style>${DASHBOARD_CSS}</style>
</head>
<body>
  <div class="container">
    <header class="hero">
      <div>
        <h1>${escapeHtml(vm.title)}</h1>
        <p class="subtitle">${escapeHtml(vm.subtitle)}</p>
        <p class="meta">Observed: ${escapeHtml(vm.observedAt)} | Repos: ${escapeHtml(status.summary.repoCount)} | PRs: ${escapeHtml(status.summary.totalPrs)} | Regressions: ${escapeHtml(status.summary.ciRegressions)}</p>
      </div>
      <span class="${tonePillClass(vm.overallTone)}">${escapeHtml(vm.overallLabel)}</span>
    </header>

    <section aria-labelledby="stages-heading">
      <h2 id="stages-heading">Factory Lifecycle Stages</h2>
      <div class="stage-grid">
        ${stageCardsHtml}
      </div>
      <div class="chart-panel">
        ${stageChartSvg}
      </div>
    </section>

    <section aria-labelledby="kpi-heading">
      <h2 id="kpi-heading">KPI Scorecard</h2>
      <div class="kpi-grid">
        ${kpiCardsHtml}
      </div>
    </section>

    <section aria-labelledby="fleet-heading">
      <h2 id="fleet-heading">Multi-Repo Fleet Status</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Repository</th><th>PRs</th><th>Frontier</th><th>Ready / Wait / Blocked</th><th>CI Regressions</th><th>WIP</th><th>Ready Issues</th></tr></thead>
          <tbody>${repoRows || '<tr><td colspan="7" class="empty">No repositories</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <section aria-labelledby="bottlenecks-heading">
      <h2 id="bottlenecks-heading">Active Bottlenecks</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Severity</th><th>Category</th><th>Scope</th><th>Detail</th></tr></thead>
          <tbody>${bottleneckRows || '<tr><td colspan="4" class="empty">No active bottlenecks</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <section aria-labelledby="traces-heading">
      <h2 id="traces-heading">Correlated Traces</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Trace</th><th>Entity</th><th>Stage</th><th>Span</th><th>Status</th><th>Duration</th></tr></thead>
          <tbody>${traceRows || '<tr><td colspan="6" class="empty">No trace spans</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <section aria-labelledby="worktrees-heading">
      <h2 id="worktrees-heading">Worktree Audit (Read-Only)</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Path</th><th>Branch</th><th>Dirty</th><th>Stale</th><th>Notes</th></tr></thead>
          <tbody>${worktreeRows || '<tr><td colspan="5" class="empty">No worktrees audited</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <footer>
      Generated by factory-monitor (read-only, zero external dependencies, strict CSP compatible).
    </footer>
  </div>
</body>
</html>
`;
}
