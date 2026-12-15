/**
 * Pure, XSS-safe, single-file, zero-CDN HTML dashboard renderer for `automation-console`.
 * Zero I/O, zero external assets, zero inline scripts so strict CSP holds.
 */

import type { RepoConventionSummary } from "../../shared/types.ts";
import {
  type AutomationDashboardInput,
  type AutomationDashboardOptions,
  buildDashboardViewModel,
  type DashboardViewModel,
  formatDurationMs,
  type KpiCardViewModel,
  type MetricTone,
  type ValidationCheckItem,
} from "./dashboard-model.ts";
import {
  escapeHtml,
  renderBottlenecksSection,
  renderDodScorecardSection,
  renderPerfOffendersSection,
  renderTracesSection,
  renderWorktreesSection,
  tonePillClass,
} from "./section-renderers.ts";
import { renderSpendWasteSection } from "./spend-renderer.ts";
import type { StageMetricsSummary } from "./stage-taxonomy.ts";
import { DASHBOARD_CSS } from "./styles.ts";
import {
  renderMeterBarSvg,
  renderSparklineSvg,
  renderStackedBarSvg,
  renderStagePipelineSvg,
} from "./svg-charts.ts";
import { issueCount } from "./work.ts";

export { escapeHtml };

function sanitizeRelativeHref(url: string | null): string | null {
  if (!url?.startsWith("/") || url.startsWith("//")) return null;
  return url;
}

function renderStageCard(stage: StageMetricsSummary): string {
  const durationSummary =
    stage.p90DurationMs !== null
      ? `p90 ${formatDurationMs(stage.p90DurationMs)}`
      : "No spans yet";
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

function renderValidationCheck(check: ValidationCheckItem): string {
  return `<article class="check-card tone-${escapeHtml(check.tone)}" data-validation-check="${escapeHtml(check.id)}">
    <div class="kpi-label">
      <span>${escapeHtml(check.label)}</span>
      <span class="${tonePillClass(check.tone)}">${escapeHtml(check.status)}</span>
    </div>
    <div class="check-value">${escapeHtml(check.value)}</div>
    <div class="kpi-detail">${escapeHtml(check.detail)}</div>
  </article>`;
}

function renderConventionRow(conv: RepoConventionSummary): string {
  const configTone: MetricTone = !conv.hasAutomationConfig
    ? "neutral"
    : conv.configValid
      ? "ok"
      : "warn";
  const configLabel = !conv.hasAutomationConfig
    ? "missing"
    : conv.configValid
      ? "valid"
      : "divergent";
  const configDetail = conv.configError
    ? ` (${escapeHtml(conv.configError)})`
    : "";
  const stagesText =
    conv.enabledStages.length > 0
      ? conv.enabledStages
          .map((stage) => `<code>${escapeHtml(stage)}</code>`)
          .join(" ")
      : '<span class="empty">none</span>';
  const conwipText =
    conv.conwipLowWater !== null || conv.conwipHighWater !== null
      ? `${conv.conwipEnabled ? "on" : "off"}: ${conv.conwipLowWater ?? "n/a"} / ${conv.conwipHighWater ?? "n/a"}`
      : "No config";
  const reviewersText =
    conv.configuredReviewers.length > 0
      ? conv.configuredReviewers
          .map((rev) => `<code>${escapeHtml(rev)}</code>`)
          .join(" ")
      : '<span class="empty">none</span>';

  return `<tr>
    <td>${escapeHtml(conv.repository)}</td>
    <td><span class="${tonePillClass(configTone)}">${escapeHtml(configLabel)}</span>${configDetail}</td>
    <td>${stagesText}</td>
    <td>${escapeHtml(conwipText)}</td>
    <td><code>${escapeHtml(conv.defaultAdapter)}</code></td>
    <td>${reviewersText}</td>
    <td><code>${escapeHtml(conv.executionMode)}</code></td>
  </tr>`;
}

export function renderReportSections(vm: DashboardViewModel): string {
  const { status, bottlenecks, traces, worktrees } = vm.snapshot;

  const stageCardsHtml = vm.stages.map(renderStageCard).join("\n");
  const stageChartSvg = renderStagePipelineSvg(vm.stages);
  const kpiCardsHtml = vm.kpiCards.map(renderKpiCard).join("\n");
  const validationHtml = vm.validationChecks
    .map(renderValidationCheck)
    .join("\n");
  const conventionRows = vm.repoConventions.map(renderConventionRow).join("");

  const repoRows = status.repositories
    .map((repo) => {
      const frontier =
        repo.frontierPr === null
          ? "Unknown"
          : `#${escapeHtml(repo.frontierPr)}`;
      const oldestAge =
        typeof repo.oldestPrAgeMs === "number" &&
        Number.isFinite(repo.oldestPrAgeMs)
          ? formatDurationMs(repo.oldestPrAgeMs)
          : repo.prCount === 0
            ? "clear"
            : "n/a";
      const demotions = repo.unattendedMergeDemotions ?? [];
      const demotionBadge =
        demotions.length > 0
          ? ` <span class="pill pill-warn">demoted (${escapeHtml(
              demotions
                .slice(0, 3)
                .map((d) => `#${d.number}`)
                .join(", "),
            )})</span>`
          : "";
      return `<tr><td>${escapeHtml(repo.repository)}${repo.stale ? " (stale)" : repo.gaps?.length ? " (partial)" : ""}${demotionBadge}</td><td>${escapeHtml(repo.prCount)}</td><td>${frontier}</td><td>${escapeHtml(repo.readyCount)} / ${escapeHtml(repo.waitingCount)} / ${escapeHtml(repo.blockedCount)}</td><td>${escapeHtml(repo.ciRegressions.length)}</td><td>${escapeHtml(repo.activeWipSlots)}/${escapeHtml(repo.maxConcurrent)}${repo.defaultLimit ? " (default)" : ""}</td><td>${escapeHtml(issueCount(repo))}</td><td>${escapeHtml(oldestAge)}</td></tr>`;
    })
    .join("");

  const safeApiUrl = sanitizeRelativeHref(vm.apiStateUrl);
  const dodSectionHtml = renderDodScorecardSection(vm.dodScorecard);
  const spendWasteSectionHtml = renderSpendWasteSection(
    vm.spendBreakdown,
    vm.wasteSummary,
  );
  const bottlenecksSectionHtml = renderBottlenecksSection(bottlenecks);
  const perfOffendersSectionHtml = renderPerfOffendersSection(bottlenecks);
  const tracesSectionHtml = renderTracesSection(traces, safeApiUrl);
  const worktreesSectionHtml = renderWorktreesSection(worktrees, safeApiUrl);

  return `<section aria-labelledby="validation-heading">
      <h2 id="validation-heading">Live Validation &amp; Health Checks</h2>
      <div class="checks-grid">
        ${validationHtml}
      </div>
    </section>

    ${dodSectionHtml}

    <section aria-labelledby="stages-heading">
      <h2 id="stages-heading">Automation stages</h2>
      <div class="stage-grid">
        ${stageCardsHtml}
      </div>
      <div class="chart-panel">
        <div class="chart-caption">Span volume by lifecycle stage (bar color reflects stage health)</div>
        ${stageChartSvg}
      </div>
    </section>

    <section aria-labelledby="kpi-heading">
      <h2 id="kpi-heading">KPI Scorecard</h2>
      <div class="kpi-grid">
        ${kpiCardsHtml}
      </div>
    </section>

    ${spendWasteSectionHtml}

    <section aria-labelledby="conventions-heading" data-section="repo-conventions">
      <h2 id="conventions-heading">Repo Conventions &amp; Stage Coverage (automation.json)</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Repository</th><th>Config</th><th>Enabled Stages</th><th>Work Admission (Low / High)</th><th>Default Harness</th><th>Configured Reviewers</th><th>Mode</th></tr></thead>
          <tbody>${conventionRows || '<tr><td colspan="7" class="empty">No automation.json repo conventions loaded yet</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    <section aria-labelledby="fleet-heading">
      <h2 id="fleet-heading">Repository status</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Repository</th><th>PRs</th><th>Next PR</th><th>Ready / Wait / Blocked</th><th>CI Regressions</th><th>PRs / limit</th><th>Ready Issues</th><th>Oldest PR Age</th></tr></thead>
          <tbody>${repoRows || '<tr><td colspan="8" class="empty">No repositories</td></tr>'}</tbody>
        </table>
      </div>
    </section>

    ${bottlenecksSectionHtml}

    ${perfOffendersSectionHtml}

    ${tracesSectionHtml}

    ${worktreesSectionHtml}`;
}

/**
 * Render a self-contained, zero-CDN, XSS-safe HTML dashboard from a canonical automation-console snapshot or KPI rollup.
 */
export function renderAutomationDashboardHtml(
  snapshot: AutomationDashboardInput,
  options: AutomationDashboardOptions = {},
): string {
  const vm = buildDashboardViewModel(snapshot, options);
  const { status } = vm.snapshot;
  const refreshMeta =
    vm.refreshIntervalSec !== null
      ? `\n  <meta http-equiv="refresh" content="${escapeHtml(vm.refreshIntervalSec)}">`
      : "";
  const safeApiUrl = sanitizeRelativeHref(vm.apiStateUrl);
  const liveControls =
    vm.refreshIntervalSec !== null || safeApiUrl !== null
      ? `<div class="live-bar" data-live-refresh="${escapeHtml(vm.refreshIntervalSec ?? 0)}">${vm.refreshIntervalSec !== null ? `<span class="pill pill-ok">Auto-refresh: ${escapeHtml(vm.refreshIntervalSec)}s</span>` : ""}<a class="action-link" href="/">Refresh now</a>${safeApiUrl ? `<a class="action-link" href="${escapeHtml(safeApiUrl)}">JSON API</a>` : ""}<a class="action-link" href="/healthz">Health</a></div>`
      : "";

  return `<!doctype html>
<html lang="en" data-theme="${escapeHtml(vm.theme)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">${refreshMeta}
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
        ${liveControls}
      </div>
      <span class="${tonePillClass(vm.overallTone)}">${escapeHtml(vm.overallLabel)}</span>
    </header>

    ${renderReportSections(vm)}

    <footer>
      Read-only repository automation report.
    </footer>
  </div>
</body>
</html>
`;
}
