/**
 * Pure HTML section rendering helpers for `slices/dashboard/html-renderer.ts`.
 * Zero I/O, zero external assets, strict XSS escaping.
 */

import type {
  BottlenecksReport,
  DodScorecard,
  TraceQueryReport,
  WorktreeAuditEntry,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { formatDurationMs, type MetricTone } from "./formatters.ts";

export const MAX_TRACE_HTML_ROWS = 60;
export const MAX_WORKTREE_HTML_ROWS = 50;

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

export function tonePillClass(tone: MetricTone): string {
  return `pill pill-${tone}`;
}

export function sanitizeExternalHref(url: string | undefined): string | null {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  if (/^https?:\/\//iu.test(trimmed)) return trimmed;
  return null;
}

export function renderDodScorecardSection(scorecard: DodScorecard): string {
  const overallTone: MetricTone =
    scorecard.overallStatus === "pass"
      ? "ok"
      : scorecard.overallStatus === "fail"
        ? "danger"
        : "neutral";
  const badges = [
    `<span class="${tonePillClass(overallTone)}">Overall: ${escapeHtml(scorecard.overallStatus)}</span>`,
    `<span class="${tonePillClass(scorecard.passedCount > 0 ? "ok" : "neutral")}">Pass: ${escapeHtml(scorecard.passedCount)}/${escapeHtml(scorecard.totalCount)}</span>`,
    `<span class="${tonePillClass(scorecard.failedCount > 0 ? "danger" : "neutral")}">Fail: ${escapeHtml(scorecard.failedCount)}</span>`,
    `<span class="pill pill-neutral">Pending: ${escapeHtml(scorecard.pendingCount)}</span>`,
  ].join(" ");

  const cards = scorecard.items
    .map(
      (
        item,
      ) => `<article class="check-card tone-${escapeHtml(item.tone)}" data-dod-kpi="${escapeHtml(item.id)}">
    <div class="kpi-label">
      <span>${escapeHtml(item.label)}</span>
      <span class="${tonePillClass(item.tone)}">${escapeHtml(item.status)}</span>
    </div>
    <div class="check-value">${escapeHtml(item.currentValue)}</div>
    <div class="kpi-detail">Target: ${escapeHtml(item.target)}</div>
    <div class="kpi-detail">${escapeHtml(item.detail)}</div>
  </article>`,
    )
    .join("\n");

  return `<section aria-labelledby="dod-heading" data-section="dod-scorecard">
      <div class="section-head">
        <h2 id="dod-heading">Program DoD Scorecard (${escapeHtml(scorecard.programRef)})</h2>
        <div class="badge-strip">${badges}</div>
      </div>
      <div class="checks-grid">
        ${cards}
      </div>
    </section>`;
}

export function renderPerfOffendersSection(
  bottlenecks: BottlenecksReport,
): string {
  const perfFinding = bottlenecks.bottlenecks.find(
    (item) => item.id === "kpi-perf-budget" || item.category === "perf-budget",
  );
  const offenders = perfFinding?.topOffenders ?? [];
  const thresholdMs =
    perfFinding?.threshold ?? bottlenecks.kpiRollup.perfBudget.budgetMs;
  const thresholdSec = Math.round(thresholdMs / 1000);
  const totalBreaches = bottlenecks.kpiRollup.perfBudget.budgetBreaches;

  const badge =
    offenders.length === 0 && totalBreaches > 0
      ? `<span class="pill pill-warn">${escapeHtml(totalBreaches)} ${totalBreaches === 1 ? "breach" : "breaches"} · job details unavailable</span>`
      : offenders.length === 0
        ? `<span class="pill pill-ok">0 offenders (&gt;${escapeHtml(thresholdSec)}s)</span>`
        : `<span class="pill pill-warn">Top ${escapeHtml(offenders.length)} of ${escapeHtml(Math.max(totalBreaches, offenders.length))} (&gt;${escapeHtml(thresholdSec)}s)</span>`;

  const rows = offenders
    .map((offender, idx) => {
      const overMs = Math.max(
        0,
        offender.durationMs - (offender.budgetMs ?? thresholdMs),
      );
      const safeUrl = sanitizeExternalHref(offender.url);
      const linkCell = safeUrl
        ? `<a class="action-link" href="${escapeHtml(safeUrl)}" rel="noopener noreferrer" target="_blank">View run</a>`
        : '<span class="empty">n/a</span>';
      return `<tr><td>#${escapeHtml(idx + 1)}</td><td><code>${escapeHtml(offender.job)}</code></td><td>${escapeHtml(offender.repository)}</td><td>${escapeHtml(formatDurationMs(offender.durationMs))}</td><td>+${escapeHtml(formatDurationMs(overMs))}</td><td>${linkCell}</td></tr>`;
    })
    .join("");

  return `<section aria-labelledby="perf-offenders-heading" data-section="perf-offenders">
      <div class="section-head">
        <h2 id="perf-offenders-heading">Micro Perf-Budget Top Offenders (&gt;${escapeHtml(thresholdSec)}s)</h2>
        <div class="badge-strip">${badge}</div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Rank</th><th>Job / Check</th><th>Repository</th><th>Duration</th><th>Over Budget</th><th>Run / Check</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="6" class="empty">${totalBreaches > 0 ? "Job details were not reported." : `No checks exceeding ${escapeHtml(formatDurationMs(thresholdMs))} (${escapeHtml(thresholdSec)}s) perf budget`}</td></tr>`}</tbody>
        </table>
      </div>
    </section>`;
}

export function renderBottlenecksSection(
  bottlenecks: BottlenecksReport,
): string {
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;
  for (const item of bottlenecks.bottlenecks) {
    if (item.severity === "high") highCount += 1;
    else if (item.severity === "medium") mediumCount += 1;
    else lowCount += 1;
  }

  const badges =
    bottlenecks.bottlenecks.length === 0
      ? '<span class="pill pill-ok">0 active</span>'
      : [
          `<span class="${tonePillClass(highCount > 0 ? "danger" : "neutral")}">High: ${escapeHtml(highCount)}</span>`,
          `<span class="${tonePillClass(mediumCount > 0 ? "warn" : "neutral")}">Medium: ${escapeHtml(mediumCount)}</span>`,
          `<span class="${tonePillClass("neutral")}">Low: ${escapeHtml(lowCount)}</span>`,
        ].join(" ");

  const rows = bottlenecks.bottlenecks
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

  return `<section aria-labelledby="bottlenecks-heading" data-section="bottlenecks">
      <div class="section-head">
        <h2 id="bottlenecks-heading">Active Bottlenecks &amp; PR-Age Alerts</h2>
        <div class="badge-strip">${badges}</div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Severity</th><th>Category</th><th>Scope</th><th>Detail</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="4" class="empty">No active bottlenecks</td></tr>'}</tbody>
        </table>
      </div>
    </section>`;
}

export function renderTracesSection(
  traces: TraceQueryReport,
  safeApiUrl: string | null,
): string {
  const flatSpans = traces.traces.flatMap((tr) =>
    tr.spans.map((sp, idx) => ({
      traceId: tr.traceId,
      entity:
        tr.entityKind && tr.entityId
          ? `${tr.entityKind}#${tr.entityId}`
          : "n/a",
      span: sp,
      order: idx,
    })),
  );
  const totalSpans = flatSpans.length;
  const sortedNewest = [...flatSpans].sort(
    (a, b) =>
      b.span.recordedAt.localeCompare(a.span.recordedAt) ||
      a.traceId.localeCompare(b.traceId) ||
      b.order - a.order,
  );
  const displayed = sortedNewest.slice(0, MAX_TRACE_HTML_ROWS);

  const traceRows = displayed
    .map(({ traceId, entity, span }) => {
      const dur =
        span.durationMs === null ? "n/a" : formatDurationMs(span.durationMs);
      return `<tr><td><code>${escapeHtml(traceId.slice(0, 12))}</code></td><td>${escapeHtml(entity)}</td><td><code>${escapeHtml(span.stage || "-")}</code></td><td>${escapeHtml(span.name)}</td><td>${escapeHtml(span.status)}</td><td>${escapeHtml(dur)}</td></tr>`;
    })
    .join("");

  const badgeTone: MetricTone = totalSpans > 0 ? "ok" : "neutral";
  const apiRef = safeApiUrl
    ? `<a class="action-link" href="${escapeHtml(safeApiUrl)}">/api/state</a>`
    : "<code>/api/state</code>";
  const truncationNote =
    totalSpans > MAX_TRACE_HTML_ROWS
      ? `<p class="section-note">Showing newest ${MAX_TRACE_HTML_ROWS} of ${escapeHtml(totalSpans)} spans; full dataset available at ${apiRef}.</p>`
      : "";

  return `<section aria-labelledby="traces-heading" data-section="traces">
      <div class="section-head">
        <h2 id="traces-heading">Correlated Traces</h2>
        <div class="badge-strip"><span class="${tonePillClass(badgeTone)}">${escapeHtml(traces.traces.length)} traces / ${escapeHtml(totalSpans)} spans</span></div>
      </div>
      ${truncationNote}
      <div class="table-wrap">
        <table>
          <thead><tr><th>Trace</th><th>Entity</th><th>Stage</th><th>Span</th><th>Status</th><th>Duration</th></tr></thead>
          <tbody>${traceRows || '<tr><td colspan="6" class="empty">No trace spans</td></tr>'}</tbody>
        </table>
      </div>
    </section>`;
}

function worktreePriority(entry: WorktreeAuditEntry): number {
  let score = 0;
  if (entry.dirty) score += 100;
  if (entry.locked) score += 50;
  if (
    entry.reasons.some((r) => r.includes("prunable") || r.includes("missing"))
  ) {
    score += 30;
  }
  if (entry.stale) score += 20;
  if (entry.detached) score += 10;
  return score;
}

export function renderWorktreesSection(
  worktrees: WorktreeAuditReport | null,
  safeApiUrl: string | null,
): string {
  const entries = worktrees?.entries ?? [];
  const sorted = [...entries].sort(
    (a, b) =>
      worktreePriority(b) - worktreePriority(a) || a.path.localeCompare(b.path),
  );
  const displayed = sorted.slice(0, MAX_WORKTREE_HTML_ROWS);

  const summaryStrip = worktrees
    ? [
        `<span class="pill pill-neutral">Total: ${escapeHtml(worktrees.totalWorktrees)}</span>`,
        `<span class="${tonePillClass(worktrees.dirtyCount > 0 ? "danger" : "ok")}">Dirty: ${escapeHtml(worktrees.dirtyCount)}</span>`,
        `<span class="${tonePillClass(worktrees.staleCount > 0 ? "warn" : "ok")}">Stale: ${escapeHtml(worktrees.staleCount)}</span>`,
        `<span class="${tonePillClass(worktrees.lockedCount > 0 ? "warn" : "neutral")}">Locked: ${escapeHtml(worktrees.lockedCount)}</span>`,
      ].join(" ")
    : '<span class="pill pill-neutral">No local clones audited</span>';

  const apiRef = safeApiUrl
    ? `<a class="action-link" href="${escapeHtml(safeApiUrl)}">/api/state</a>`
    : "<code>/api/state</code>";
  const truncationNote =
    entries.length > MAX_WORKTREE_HTML_ROWS
      ? `<p class="section-note">Showing top ${MAX_WORKTREE_HTML_ROWS} of ${escapeHtml(entries.length)} worktrees (actionable issues first); full dataset available at ${apiRef}.</p>`
      : "";

  const worktreeRows = displayed
    .map(
      (wt) =>
        `<tr><td><code>${escapeHtml(wt.path)}</code></td><td>${escapeHtml(wt.branch)}</td><td>${wt.dirty ? "yes" : "no"}</td><td>${wt.stale ? "yes" : "no"}</td><td>${escapeHtml(wt.reasons.join("; ") || "clean")}</td></tr>`,
    )
    .join("");

  return `<section aria-labelledby="worktrees-heading" data-section="worktrees">
      <div class="section-head">
        <h2 id="worktrees-heading">Worktree Audit (Read-Only)</h2>
        <div class="badge-strip">${summaryStrip}</div>
      </div>
      ${truncationNote}
      <div class="table-wrap">
        <table>
          <thead><tr><th>Path</th><th>Branch</th><th>Dirty</th><th>Stale</th><th>Notes</th></tr></thead>
          <tbody>${worktreeRows || '<tr><td colspan="5" class="empty">No worktrees audited</td></tr>'}</tbody>
        </table>
      </div>
    </section>`;
}
