/**
 * Pure HTML section renderer for Quota, Spend & Waste Breakdown on the automation-console dashboard.
 * Zero I/O, zero external assets, strict XSS escaping, zero em-dashes.
 */

import type {
  KpiCategorySpend,
  KpiWasteSummary,
} from "../../shared/kpi-types.ts";
import type { SpendBreakdownSummary } from "../../shared/types.ts";
import {
  formatCompactCount,
  formatPercent,
  type MetricTone,
} from "./formatters.ts";
import { escapeHtml, tonePillClass } from "./section-renderers.ts";

export function formatUsd(value: number): string {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  return `$${safe.toFixed(2)}`;
}

function renderCategoryCard(
  id: string,
  label: string,
  spend: KpiCategorySpend,
  totalCostUsd: number,
): string {
  const share =
    totalCostUsd > 0 ? formatPercent(spend.costUsd / totalCostUsd) : "0.0%";
  const tone: MetricTone =
    spend.runs > 0 || spend.costUsd > 0 ? "ok" : "neutral";
  return `<article class="check-card tone-${tone}" data-spend-category="${escapeHtml(id)}">
    <div class="kpi-label">
      <span>${escapeHtml(label)}</span>
      <span class="${tonePillClass(tone)}">${escapeHtml(share)}</span>
    </div>
    <div class="check-value">${escapeHtml(formatUsd(spend.costUsd))} (${escapeHtml(spend.runs)} runs)</div>
    <div class="kpi-detail">In ${escapeHtml(formatCompactCount(spend.inputTokens))} / Out ${escapeHtml(formatCompactCount(spend.outputTokens))}</div>
    <div class="kpi-detail">CacheRead ${escapeHtml(formatCompactCount(spend.cacheReadTokens))} / CacheCreate ${escapeHtml(formatCompactCount(spend.cacheCreationTokens))}</div>
  </article>`;
}

/**
 * Render the responsive Quota, Spend & Waste Breakdown section covering:
 * 1) Category split (Automation vs Evals vs Maintenance)
 * 2) Waste & Loop Diagnostics (max-turns, fallback handoffs, failed-run spend, handoff reasons)
 * 3) Spend by Lane table
 * 4) Spend by Credential and Spend by Model tables
 */
export function renderSpendWasteSection(
  spend: SpendBreakdownSummary,
  waste: KpiWasteSummary,
): string {
  const maxTurnsTone: MetricTone =
    waste.maxTurnsCount >= 3
      ? "danger"
      : waste.maxTurnsCount > 0
        ? "warn"
        : "ok";
  const handoffTone: MetricTone =
    waste.fallbackHandoffCount >= 3
      ? "danger"
      : waste.fallbackHandoffCount > 0
        ? "warn"
        : "ok";
  const failedSpendTone: MetricTone =
    waste.failedRunCostUsd > 0 ? "warn" : "ok";

  const reasonEntries = Object.entries(waste.handoffReasons).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const reasonsHtml =
    reasonEntries.length > 0
      ? reasonEntries
          .slice(0, 5)
          .map(
            ([reason, count]) =>
              `<span class="pill pill-warn">${escapeHtml(reason)}: ${escapeHtml(count)}</span>`,
          )
          .join(" ")
      : '<span class="empty">none</span>';

  const badges = [
    `<span class="pill pill-neutral">Total: ${escapeHtml(formatUsd(spend.totalCostUsd))} USD</span>`,
    `<span class="pill pill-neutral">CacheCreate: ${escapeHtml(formatCompactCount(spend.totalCacheCreationTokens))}</span>`,
    `<span class="${tonePillClass(maxTurnsTone)}">max-turns: ${escapeHtml(waste.maxTurnsCount)}</span>`,
    `<span class="${tonePillClass(handoffTone)}">handoffs: ${escapeHtml(waste.fallbackHandoffCount)}</span>`,
  ].join(" ");

  const categoryCards = [
    renderCategoryCard(
      "automation",
      "Automation",
      spend.spendByCategory.automation,
      spend.totalCostUsd,
    ),
    renderCategoryCard(
      "evals",
      "Evals",
      spend.spendByCategory.evals,
      spend.totalCostUsd,
    ),
    renderCategoryCard(
      "maintenance",
      "Maintenance",
      spend.spendByCategory.maintenance,
      spend.totalCostUsd,
    ),
  ].join("\n");

  const maxTurnsRepos = Object.entries(waste.maxTurnsByRepo ?? {}).sort(
    (a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]),
  );
  const maxTurnsRepoDetail =
    maxTurnsRepos.length > 0
      ? `Repos: ${maxTurnsRepos
          .slice(0, 3)
          .map(
            ([repo, stats]) =>
              `${repo} (${stats.count}, ${formatUsd(stats.costUsd)})`,
          )
          .join(
            ", ",
          )}${maxTurnsRepos.length > 3 ? `, +${maxTurnsRepos.length - 3} more` : ""}`
      : "Runs stopped by max-turns budget ceiling";

  const nonMaxTurnsFailedUsd = Math.max(
    0,
    waste.failedRunCostUsd - waste.maxTurnsCostUsd,
  );
  const failedSpendDetail =
    waste.failedRunCostUsd > 0 && waste.maxTurnsCostUsd > 0
      ? nonMaxTurnsFailedUsd < 0.005
        ? `All ${formatUsd(waste.failedRunCostUsd)} from max-turns failures (non-max-turns failures had $0 AI spend)`
        : `${formatUsd(waste.maxTurnsCostUsd)} max-turns + ${formatUsd(nonMaxTurnsFailedUsd)} other failed runs`
      : "Direct spend across failed or timed-out runs";

  const wasteCards = [
    `<article class="check-card tone-${maxTurnsTone}" data-waste-metric="max-turns">
      <div class="kpi-label"><span>Max-Turns Hits</span><span class="${tonePillClass(maxTurnsTone)}">${escapeHtml(waste.maxTurnsCount)}</span></div>
      <div class="check-value">${escapeHtml(formatUsd(waste.maxTurnsCostUsd))} wasted</div>
      <div class="kpi-detail">${escapeHtml(maxTurnsRepoDetail)}</div>
    </article>`,
    `<article class="check-card tone-${handoffTone}" data-waste-metric="fallback-handoffs">
      <div class="kpi-label"><span>Fallback Handoffs</span><span class="${tonePillClass(handoffTone)}">${escapeHtml(waste.fallbackHandoffCount)}</span></div>
      <div class="check-value">${escapeHtml(formatUsd(waste.fallbackCostUsd))} fallback spend</div>
      <div class="kpi-detail">Runs routed across fallback credentials or lanes</div>
    </article>`,
    `<article class="check-card tone-${failedSpendTone}" data-waste-metric="failed-spend">
      <div class="kpi-label"><span>Failed-Run Spend</span><span class="${tonePillClass(failedSpendTone)}">${escapeHtml(waste.failedRunCostUsd > 0 ? "warn" : "ok")}</span></div>
      <div class="check-value">${escapeHtml(formatUsd(waste.failedRunCostUsd))}</div>
      <div class="kpi-detail">${escapeHtml(failedSpendDetail)}</div>
    </article>`,
    `<article class="check-card tone-${reasonEntries.length > 0 ? "warn" : "neutral"}" data-waste-metric="handoff-reasons">
      <div class="kpi-label"><span>Top Handoff Reasons</span><span class="pill pill-neutral">${escapeHtml(reasonEntries.length)}</span></div>
      <div class="badge-strip">${reasonsHtml}</div>
      <div class="kpi-detail">Low-cardinality handoff causes</div>
    </article>`,
  ].join("\n");

  const hasCostedLane = spend.spendByLane.some(
    (lane) =>
      lane.costUsd > 0 ||
      lane.inputTokens > 0 ||
      lane.outputTokens > 0 ||
      lane.cacheReadTokens > 0 ||
      lane.cacheCreationTokens > 0,
  );
  const visibleLanes = hasCostedLane
    ? spend.spendByLane.filter(
        (lane) =>
          lane.costUsd > 0 ||
          lane.inputTokens > 0 ||
          lane.outputTokens > 0 ||
          lane.cacheReadTokens > 0 ||
          lane.cacheCreationTokens > 0 ||
          lane.failedRuns > 0 ||
          lane.maxTurnsCount > 0,
      )
    : spend.spendByLane;
  const omittedZeroSpendLanes = spend.spendByLane.length - visibleLanes.length;

  const laneRows = visibleLanes
    .map((lane) => {
      const failPill =
        lane.failedRuns > 0
          ? `<span class="pill pill-danger">${escapeHtml(lane.failedRuns)}</span>`
          : "0";
      const mtPill =
        lane.maxTurnsCount > 0
          ? `<span class="pill pill-warn">${escapeHtml(lane.maxTurnsCount)}</span>`
          : "0";
      return `<tr><td><code>${escapeHtml(lane.lane)}</code></td><td><span class="pill pill-neutral">${escapeHtml(lane.category)}</span></td><td>${escapeHtml(lane.runs)}</td><td>${failPill}</td><td>${mtPill}</td><td>${escapeHtml(formatCompactCount(lane.inputTokens))} / ${escapeHtml(formatCompactCount(lane.outputTokens))}</td><td>${escapeHtml(formatCompactCount(lane.cacheReadTokens))} / ${escapeHtml(formatCompactCount(lane.cacheCreationTokens))}</td><td>${escapeHtml(formatUsd(lane.costUsd))}</td></tr>`;
    })
    .join("");

  const credEntries = Object.entries(spend.spendByCredential).sort(
    (a, b) => b[1].costUsd - a[1].costUsd || a[0].localeCompare(b[0]),
  );
  const credRows = credEntries
    .map(
      ([cred, stats]) =>
        `<tr><td><code>${escapeHtml(cred)}</code></td><td>${escapeHtml(stats.runs)}</td><td>${escapeHtml(stats.handoffs)}</td><td>${escapeHtml(formatUsd(stats.costUsd))}</td></tr>`,
    )
    .join("");

  const modelEntries = Object.entries(spend.spendByModel).sort(
    (a, b) => b[1].costUsd - a[1].costUsd || a[0].localeCompare(b[0]),
  );
  const modelRows = modelEntries
    .map(
      ([model, stats]) =>
        `<tr><td><code>${escapeHtml(model)}</code></td><td>${escapeHtml(stats.runs)}</td><td>${escapeHtml(formatUsd(stats.costUsd))}</td></tr>`,
    )
    .join("");

  return `<section aria-labelledby="spend-waste-heading" data-section="spend-waste">
      <div class="section-head">
        <h2 id="spend-waste-heading">Quota, Spend &amp; Waste Breakdown</h2>
        <div class="badge-strip">${badges}</div>
      </div>
      <div class="spend-category-grid">
        ${categoryCards}
      </div>
      <div class="checks-grid">
        ${wasteCards}
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Lane</th><th>Category</th><th>Runs</th><th>Failed</th><th>Max-Turns</th><th>In / Out</th><th>CacheRead / CacheCreate</th><th>Spend (USD)</th></tr></thead>
          <tbody>${laneRows || '<tr><td colspan="8" class="empty">No lane spend recorded yet</td></tr>'}</tbody>
        </table>
      </div>
      ${omittedZeroSpendLanes > 0 ? `<p class="section-note">${escapeHtml(omittedZeroSpendLanes)} zero-spend non-AI workflow lane(s) with 0 failures omitted from spend table.</p>` : ""}
      <div class="spend-split-grid">
        <div class="table-wrap">
          <table>
            <thead><tr><th>Credential</th><th>Runs</th><th>Handoffs</th><th>Spend (USD)</th></tr></thead>
            <tbody>${credRows || '<tr><td colspan="4" class="empty">No credential spend recorded yet</td></tr>'}</tbody>
          </table>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Model</th><th>Runs</th><th>Spend (USD)</th></tr></thead>
            <tbody>${modelRows || '<tr><td colspan="3" class="empty">No model spend recorded yet</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    </section>`;
}
