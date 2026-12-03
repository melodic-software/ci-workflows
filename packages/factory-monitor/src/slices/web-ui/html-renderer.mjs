/**
 * XSS-safe HTML dashboard renderer for `factory-monitor` loopback Web UI.
 * Escapes every dynamic value and avoids inline scripts so strict CSP holds.
 */

/** @typedef {import("../../shared/types.js").BottlenecksReport} BottlenecksReport */
/** @typedef {import("../../shared/types.js").FleetStatusReport} FleetStatusReport */
/** @typedef {import("../../shared/types.js").TraceQueryReport} TraceQueryReport */
/** @typedef {import("../../shared/types.js").WorktreeAuditReport} WorktreeAuditReport */

/**
 * Escape HTML special characters (`&`, `<`, `>`, `"`, `'`) to neutralize XSS payloads.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Render the read-only factory monitor HTML dashboard.
 * @param {{
 *   readonly status: FleetStatusReport;
 *   readonly bottlenecks: BottlenecksReport;
 *   readonly traces: TraceQueryReport;
 *   readonly worktrees?: WorktreeAuditReport | null;
 * }} data
 * @returns {string}
 */
export function renderDashboardHtml(data) {
  const { status, bottlenecks, traces, worktrees } = data;
  const repoRows = status.repositories
    .map((repo) => {
      const frontier =
        repo.frontierPr === null ? "clear" : `#${repo.frontierPr}`;
      return `<tr><td>${escapeHtml(repo.repository)}</td><td>${repo.prCount}</td><td>${escapeHtml(frontier)}</td><td>${repo.readyCount} / ${repo.waitingCount} / ${repo.blockedCount}</td><td>${repo.ciRegressions.length}</td><td>${repo.activeWipSlots}/${repo.maxConcurrent}</td></tr>`;
    })
    .join("");

  const bottleneckRows = bottlenecks.bottlenecks
    .map(
      (item) =>
        `<tr><td>${escapeHtml(item.severity)}</td><td>${escapeHtml(item.category)}</td><td>${escapeHtml(item.repository ?? "fleet")}</td><td>${escapeHtml(item.summary)}</td></tr>`,
    )
    .join("");

  const traceRows = traces.traces
    .flatMap((tr) =>
      tr.spans.map(
        (sp) =>
          `<tr><td><code>${escapeHtml(tr.traceId.slice(0, 12))}</code></td><td>${escapeHtml(tr.entityKind && tr.entityId ? `${tr.entityKind}#${tr.entityId}` : "n/a")}</td><td>${escapeHtml(sp.stage || "-")}</td><td>${escapeHtml(sp.name)}</td><td>${escapeHtml(sp.status)}</td></tr>`,
      ),
    )
    .join("");

  const wtRows = (worktrees?.entries ?? [])
    .map(
      (wt) =>
        `<tr><td><code>${escapeHtml(wt.path)}</code></td><td>${escapeHtml(wt.branch)}</td><td>${wt.dirty}</td><td>${wt.stale}</td><td>${escapeHtml(wt.reasons.join("; ") || "clean")}</td></tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Factory Monitor</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 2rem; background: #0f172a; color: #e2e8f0; }
    h1, h2 { color: #f8fafc; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 1.5rem; background: #1e293b; }
    th, td { border: 1px solid #334155; padding: 0.5rem 0.75rem; text-align: left; font-size: 0.9rem; }
    th { background: #0f172a; color: #94a3b8; }
    code { color: #38bdf8; }
    .meta { color: #94a3b8; margin-bottom: 1.5rem; }
  </style>
</head>
<body>
  <h1>Factory Monitor (Read-Only)</h1>
  <p class="meta">Observed: ${escapeHtml(status.observedAt)} | Repos: ${status.summary.repoCount} | PRs: ${status.summary.totalPrs} | Regressions: ${status.summary.ciRegressions}</p>

  <h2>Multi-Repo Fleet Status</h2>
  <table>
    <thead><tr><th>Repository</th><th>PRs</th><th>Frontier</th><th>Ready / Wait / Blocked</th><th>CI Regressions</th><th>WIP</th></tr></thead>
    <tbody>${repoRows || '<tr><td colspan="6">No repositories</td></tr>'}</tbody>
  </table>

  <h2>Active Bottlenecks</h2>
  <table>
    <thead><tr><th>Severity</th><th>Category</th><th>Scope</th><th>Detail</th></tr></thead>
    <tbody>${bottleneckRows || '<tr><td colspan="4">No active bottlenecks</td></tr>'}</tbody>
  </table>

  <h2>Correlated Traces</h2>
  <table>
    <thead><tr><th>Trace</th><th>Entity</th><th>Stage</th><th>Span</th><th>Status</th></tr></thead>
    <tbody>${traceRows || '<tr><td colspan="5">No trace spans</td></tr>'}</tbody>
  </table>

  <h2>Worktree Audit (Read-Only)</h2>
  <table>
    <thead><tr><th>Path</th><th>Branch</th><th>Dirty</th><th>Stale</th><th>Notes</th></tr></thead>
    <tbody>${wtRows || '<tr><td colspan="5">No worktrees audited</td></tr>'}</tbody>
  </table>
</body>
</html>
`;
}
