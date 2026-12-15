/**
 * Self-contained dark and light theme stylesheet for the automation-console HTML dashboard.
 * Zero external fonts, zero external URLs, zero CDN references.
 */

const STANDALONE_THEME = `
:root {
  --bg: #0b1120;
  --surface: #111827;
  --surface-elevated: #1e293b;
  --surface-track: #1f2937;
  --border: #334155;
  --text-primary: #f8fafc;
  --text-muted: #94a3b8;
  --accent: #38bdf8;
  --tone-ok: #22c55e;
  --tone-warn: #f59e0b;
  --tone-danger: #ef4444;
  --tone-neutral: #64748b;
  color-scheme: dark light;
}
@media (prefers-color-scheme: light) {
  :root[data-theme="auto"] {
    --bg: #f8fafc;
    --surface: #ffffff;
    --surface-elevated: #f1f5f9;
    --surface-track: #e2e8f0;
    --border: #cbd5e1;
    --text-primary: #0f172a;
    --text-muted: #475569;
    --accent: #0284c7;
    --tone-ok: #16a34a;
    --tone-warn: #d97706;
    --tone-danger: #dc2626;
    --tone-neutral: #64748b;
  }
}
:root[data-theme="light"] {
  --bg: #f8fafc;
  --surface: #ffffff;
  --surface-elevated: #f1f5f9;
  --surface-track: #e2e8f0;
  --border: #cbd5e1;
  --text-primary: #0f172a;
  --text-muted: #475569;
  --accent: #0284c7;
  --tone-ok: #16a34a;
  --tone-warn: #d97706;
  --tone-danger: #dc2626;
  --tone-neutral: #64748b;
}
`;

export const REPORT_CSS = `
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 1.75rem;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: var(--bg);
  color: var(--text-primary);
  line-height: 1.45;
}
.container { max-width: 1320px; margin: 0 auto; }
header.hero {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
  padding-bottom: 1rem;
  margin-bottom: 1.5rem;
  border-bottom: 1px solid var(--border);
}
h1 { margin: 0 0 0.25rem; font-size: 1.6rem; letter-spacing: -0.01em; }
h2 { margin: 1.75rem 0 0.75rem; font-size: 1.15rem; color: var(--text-primary); }
.subtitle { margin: 0; color: var(--text-muted); font-size: 0.9rem; }
.meta { margin: 0.4rem 0 0; color: var(--text-muted); font-size: 0.85rem; }
.pill {
  white-space: nowrap;
  overflow-wrap: normal;
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.2rem 0.65rem;
  border-radius: 999px;
  font-size: 0.78rem;
  font-weight: 600;
  border: 1px solid var(--border);
  background: var(--surface-elevated);
}
.pill-ok { color: var(--tone-ok); border-color: var(--tone-ok); }
.pill-warn { color: var(--tone-warn); border-color: var(--tone-warn); }
.pill-danger { color: var(--tone-danger); border-color: var(--tone-danger); }
.pill-neutral { color: var(--text-muted); }
.live-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.65rem;
}
.action-link {
  display: inline-flex;
  align-items: center;
  padding: 0.22rem 0.65rem;
  border-radius: 6px;
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--accent);
  border: 1px solid var(--border);
  background: var(--surface-elevated);
  text-decoration: none;
}
.action-link:hover { border-color: var(--accent); }
.checks-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 0.75rem;
  margin-bottom: 1.25rem;
}
.check-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-left: 3px solid var(--tone-neutral);
  border-radius: 8px;
  padding: 0.75rem 0.85rem;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}
.check-card.tone-ok { border-left-color: var(--tone-ok); }
.check-card.tone-warn { border-left-color: var(--tone-warn); }
.check-card.tone-danger { border-left-color: var(--tone-danger); }
.check-value { font-size: 1rem; font-weight: 700; color: var(--text-primary); }
.stage-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(168px, 1fr));
  gap: 0.75rem;
  margin-bottom: 1rem;
}
.stage-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-top: 3px solid var(--tone-neutral);
  border-radius: 8px;
  padding: 0.75rem;
}
.stage-card.tone-ok { border-top-color: var(--tone-ok); }
.stage-card.tone-warn { border-top-color: var(--tone-warn); }
.stage-card.tone-danger { border-top-color: var(--tone-danger); }
.stage-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 0.35rem;
  margin-bottom: 0.3rem;
}
.stage-name { font-weight: 600; font-size: 0.92rem; }
.stage-step { font-size: 0.75rem; color: var(--text-muted); }
.stage-lane {
  display: inline-block;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.74rem;
  color: var(--accent);
  margin-bottom: 0.45rem;
}
.stage-metric { font-size: 0.82rem; color: var(--text-primary); }
.stage-sub { font-size: 0.76rem; color: var(--text-muted); margin-top: 0.2rem; }
.chart-panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.85rem 1rem;
  margin-bottom: 1.5rem;
}
.chart-caption {
  font-size: 0.78rem;
  color: var(--text-muted);
  margin-bottom: 0.45rem;
}
.stage-chart { width: 100%; max-width: 620px; height: auto; display: block; }
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(235px, 1fr));
  gap: 0.85rem;
  margin-bottom: 1.5rem;
}
.spend-category-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 0.75rem;
  margin-bottom: 0.85rem;
}
.spend-split-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 460px), 1fr));
  gap: 0.85rem;
}
.kpi-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.9rem 1rem;
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
}
.kpi-label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 0.8rem;
  color: var(--text-muted);
  font-weight: 600;
}
.kpi-value { font-size: 1.3rem; font-weight: 700; letter-spacing: -0.01em; }
.kpi-detail { font-size: 0.78rem; color: var(--text-muted); }
.kpi-viz { display: flex; flex-direction: column; gap: 0.35rem; margin-top: auto; }
.sparkline, .meter-bar { width: 100%; height: auto; display: block; }
.table-wrap {
  overflow-x: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  margin-bottom: 1.25rem;
}
table { width: 100%; border-collapse: collapse; }
th, td {
  border-bottom: 1px solid var(--border);
  padding: 0.55rem 0.7rem;
  text-align: left;
  font-size: 0.85rem;
  vertical-align: top;
}
td { overflow-wrap: anywhere; }
.table-wrap td:has(.pill) { overflow-wrap: normal; }
.table-wrap td:has(.pill) code { overflow-wrap: anywhere; }
tr:last-child td { border-bottom: none; }
th {
  background: var(--surface-elevated);
  color: var(--text-muted);
  font-weight: 600;
  font-size: 0.76rem;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}
code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.8rem;
  color: var(--accent);
  overflow-wrap: anywhere;
  word-break: break-word;
}
@media (max-width: 900px) {
  body { padding: 1rem; }
  th, td { padding: 0.42rem 0.48rem; font-size: 0.78rem; }
  th { font-size: 0.7rem; }
  code { font-size: 0.74rem; }
}
.empty { color: var(--text-muted); font-style: italic; }
.section-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.65rem;
  margin: 1.75rem 0 0.75rem;
}
.section-head h2 { margin: 0; }
.badge-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}
.section-note {
  margin: 0 0 0.6rem;
  color: var(--text-muted);
  font-size: 0.82rem;
}
footer {
  margin-top: 2rem;
  padding-top: 0.85rem;
  border-top: 1px solid var(--border);
  color: var(--text-muted);
  font-size: 0.78rem;
}
`;

export const DASHBOARD_CSS = STANDALONE_THEME + REPORT_CSS;
