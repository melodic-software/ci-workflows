import { collectionBanner, collectionControls } from "./collection-banner.ts";
import type { DashboardViewModel as Model } from "./dashboard-model.ts";
import {
  collection,
  mainBranch,
  slowChecks,
  sources,
  traces,
  worktrees,
} from "./diagnostics.ts";
import { renderReportSections } from "./html-renderer.ts";
import { renderLiveConsoleSection } from "./live-panel.ts";
import {
  activity,
  costBy,
  limits,
  metrics,
  targets,
  workflows,
} from "./measures.ts";
import { MONITOR_CSS } from "./monitor-styles.ts";
import { overview } from "./overview.ts";
import {
  hidden,
  navigation,
  parseQuery,
  type Query,
  select,
  settings,
  type Topic,
  target,
  titles,
  url,
} from "./query.ts";
import { type Listing, renderListing } from "./records.ts";
import { escapeHtml as esc } from "./section-renderers.ts";
import { REPORT_CSS } from "./styles.ts";
import {
  alerts,
  alertsFor,
  configuration,
  pulls,
  repositories,
} from "./work.ts";

interface Page {
  list: (vm: Model, q: Query) => Listing;
  combined?: boolean;
  historical?: boolean;
}
const pages: Record<Exclude<Topic, "overview">, Page> = {
  alerts: { list: alerts, historical: true },
  slow: { list: slowChecks, historical: true },
  main: { list: mainBranch },
  repositories: { list: repositories },
  pulls: { list: pulls },
  configuration: { list: configuration },
  targets: { list: targets, combined: true, historical: true },
  activity: { list: activity, historical: true },
  metrics: { list: metrics, historical: true },
  workflows: { list: workflows, combined: true, historical: true },
  limits: { list: limits, historical: true },
  models: { list: costBy, combined: true, historical: true },
  credentials: { list: costBy, combined: true, historical: true },
  collection: { list: collection, combined: true },
  traces: { list: traces, historical: true },
  worktrees: { list: worktrees },
  sources: { list: sources, combined: true },
};

function menu(vm: Model, q: Query) {
  const count = alertsFor(vm, q).length;
  const links = navigation
    .map(([name, topics]) => {
      const items = topics
        .map((view) => {
          const current = view === q.view ? ' aria-current="page"' : "";
          const mark =
            view === "alerts" && count ? `<span>${count}</span>` : "";
          return `<a href="${target(q, view)}"${current}>${titles[view]}${mark}</a>`;
        })
        .join("");
      return `<div>${name ? `<h2>${name}</h2>` : ""}${items}</div>`;
    })
    .join("");
  return `<nav id="topics" aria-label="Monitor" tabindex="-1"><a class="return" href="#main">Close menu</a>${links}</nav>`;
}
function preferences(q: Query) {
  const keys = Object.keys(settings) as (keyof typeof settings)[];
  return `<details class="appearance"><summary>Appearance</summary>
 <form method="get">${hidden(q, keys)}${keys.map((k) => select(q, k, settings[k])).join("")}
 <button>Apply appearance</button><small>Bookmark this view to keep these settings.</small></form></details>`;
}
function header(
  vm: Model,
  q: Query,
  repos: string[],
  live: boolean,
  csrfToken?: string,
) {
  const sec = vm.refreshIntervalSec;
  const refresh =
    sec && q.view === "overview"
      ? live
        ? `<a href="${url(q)}">Stop auto-refresh (${sec}s)</a>`
        : `<a href="${url(q, { pause: "" })}&amp;live=1">Auto-refresh every ${sec}s</a>`
      : "";
  const timestamp = vm.snapshot.collector?.completedAt ?? vm.observedAt;
  const time = timestamp.replace("T", " ").replace(/(\.\d+)?Z$/u, " UTC");
  return `<header class="toolbar">
 <a href="${target(q, "overview")}" class="brand"><svg width="21" height="21" viewBox="0 0 20 20" aria-hidden="true"><path fill="currentColor" d="M1 1h18v5H1zM1 8h12v5H1zM1 15h6v4H1z"/></svg>Repository automation</a>
 <a class="jump" href="#topics" aria-controls="topics">Menu ↓</a>
 ${
   live
     ? ""
     : `<form class="scope" method="get">${hidden(q, ["repo", "filter", "group", "page", "open", "q"])}${select(q, "repo", repos, "Repository", "All repositories")}<button aria-label="Apply repository scope" title="Changing repository clears search and filters">Apply</button></form>
 ${preferences(q)}`
 }</header>
 <div class="updates" data-live-refresh="${live ? sec : 0}">
 <span>${vm.snapshot.collector?.cycleCount === 0 ? "Starting" : "Collected"} <time datetime="${esc(timestamp)}">${esc(time)}</time></span>
 ${refresh}${live ? "" : `<a href="${url(q)}">Refresh now</a>${collectionControls(vm, q, csrfToken)}`}</div>`;
}
function content(vm: Model, q: Query, repos: string[], live: boolean) {
  if (q.repo && !repos.includes(q.repo))
    return `<h1>Repository unavailable</h1><p class="empty-state">${esc(q.repo)} is missing from this snapshot. <a href="${target(q, q.view, { repo: "" })}">Show all repositories</a></p>`;
  if (q.view === "overview") {
    const report =
      q.repo || live
        ? ""
        : `<details class="report"><summary>Full report for all repositories</summary>${renderReportSections(vm)}</details>`;
    return overview(vm, q) + report;
  }
  const page = pages[q.view];
  const heading = `<h1>${q.repo && q.view === "activity" ? "Stage activity" : titles[q.view]}</h1>`;
  if (q.repo && page.combined)
    return (
      heading +
      `<p class="empty-state">This report combines all repositories. <a href="${target(q, q.view, { repo: "" })}">View combined report</a></p>`
    );
  const list = page.list(vm, q);
  const local =
    page.historical &&
    vm.snapshot.collector &&
    vm.snapshot.collector.discoveryMode !== "offline" &&
    !(q.repo && q.view === "metrics");
  if (local) {
    const limited = vm.snapshot.collector?.historyLimits?.some(
      (e) => !q.repo || q.repo === e.repository,
    );
    const note =
      "Historical totals reflect records available to this collector" +
      (limited ? " · limited history." : " and can vary by machine.");
    list.note = list.note ? `${list.note.replace(/[.]$/u, "")}. ${note}` : note;
  }
  return heading + renderListing(q, list);
}

export interface RenderMonitorExtras {
  readonly liveConsole?: boolean | undefined;
  readonly csrfToken?: string | undefined;
}

export function renderMonitor(
  vm: Model,
  params: URLSearchParams,
  extras: RenderMonitorExtras = {},
) {
  const q = parseQuery(params, vm.theme);
  const repos = vm.snapshot.status.repositories.map((r) => r.repository).sort();
  const live =
    !!vm.refreshIntervalSec &&
    params.get("live") === "1" &&
    !q.pause &&
    q.view === "overview" &&
    !q.q &&
    !q.open &&
    !q.filter &&
    !q.group;
  const refresh = live
    ? `<meta http-equiv="refresh" content="${vm.refreshIntervalSec}">`
    : "";
  const clientScript =
    extras.liveConsole && !live ? '<script src="/app.js" defer></script>' : "";
  const liveSection =
    extras.liveConsole && !live ? renderLiveConsoleSection(repos) : "";
  const errors =
    vm.snapshot.collector?.errors.filter(
      (e) => !q.repo || e.repository === "*" || e.repository === q.repo,
    ) ?? [];
  const partial = vm.snapshot.status.repositories.filter(
    (r) => (!q.repo || q.repo === r.repository) && (r.stale || r.gaps?.length),
  );
  const warning =
    errors.length || partial.length
      ? `<p class="warning">Incomplete data · ${[...new Set([...partial.map((r) => r.repository), ...errors.map((e) => (e.repository === "*" ? "Collector" : e.repository))])].slice(0, 2).map(esc).join(", ")}. Counts may be partial or stale. <a href="${target(q, "collection", { repo: "", filter: "Incomplete" })}">Inspect collection</a></p>`
      : "";
  return `<!doctype html>
<html lang="en" data-theme="${esc(q.theme)}" data-type="${q.type}" data-accent="${q.accent}" data-spacing="${q.spacing}" data-signals="${q.signals}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${refresh}
<title>${titles[q.view]} · ${esc(vm.title)}</title>
<style>${REPORT_CSS}\n${MONITOR_CSS}</style>${clientScript}</head>
<body><a class="skip" href="#main">Skip to content</a>
${header(vm, q, repos, live, extras.csrfToken)}${collectionBanner(vm, q, live, extras.csrfToken)}
<div class="layout">${menu(vm, q)}<main id="main" tabindex="-1">${warning}${content(vm, q, repos, live)}${liveSection}
<footer>Read-only · <a href="${target(q, "sources", { repo: "" })}">Data sources</a> · <a href="/api/state">JSON for all repositories</a> · <a href="/healthz">Health</a></footer>
</main></div></body></html>`;
}
