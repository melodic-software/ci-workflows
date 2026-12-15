import type { DashboardViewModel as Model } from "./dashboard-model.ts";
import { categoryName } from "./evidence.ts";
import { type Query, type Topic, target } from "./query.ts";
import { badge, show, table } from "./records.ts";
import { escapeHtml as esc } from "./section-renderers.ts";
import {
  alertsFor,
  alertTitle,
  inScope,
  pulls,
  repositories,
  shortName,
} from "./work.ts";

function section(title: string, link: string, label: string, body: string) {
  return `<section class="block"><div class="between"><h2>${esc(title)}</h2><a href="${link}">${esc(label)} →</a></div>${body}</section>`;
}
function summary(vm: Model, q: Query) {
  const rows = vm.snapshot.status.repositories.filter((r) =>
    inScope(q, r.repository),
  );
  const sum = (
    key:
      | "prCount"
      | "readyCount"
      | "waitingCount"
      | "blockedCount"
      | "openReadyIssues"
      | "activeWipSlots"
      | "maxConcurrent",
  ) => rows.reduce((n, r) => n + r[key], 0);
  const n = rows.length;
  const over = rows.filter((r) => r.activeWipSlots > r.maxConcurrent).length;
  const count = (value: number) =>
    `${value} ${value === 1 ? "repository" : "repositories"}`;
  const metric = (
    label: string,
    value: number | string,
    detail: string,
    view: Topic,
    filter = "",
    tone = "",
  ) =>
    `<a href="${target(q, view, { filter })}"><span>${label}</span><strong class="${tone}">${value}</strong><small>${detail}</small></a>`;
  const blocked = sum("blockedCount"),
    used = sum("activeWipSlots"),
    max = sum("maxConcurrent");
  const defaults = rows.filter((r) => r.defaultLimit).length;
  const limit = defaults
    ? `Includes drafts · ${defaults} default ${defaults === 1 ? "limit" : "limits"}`
    : "Open PRs include drafts";
  const incomplete =
    rows.some((r) => r.stale || r.gaps?.some((g) => g.source === "Issues")) ||
    vm.snapshot.collector?.errors.some(
      (e) => !q.repo || e.repository === q.repo || e.repository === "*",
    );
  const ready = sum("openReadyIssues");
  const title = q.repo ? shortName(vm, q.repo) : "Repository health";
  const subtitle =
    q.repo ||
    `${rows.filter((r) => r.prCount).length} of ${n} repositories have open pull requests`;
  return `<div class="between intro"><div><h1>${esc(title)}</h1><p>${esc(subtitle)}</p></div><a href="${target(q, "configuration")}">Configuration →</a></div>
 <div class="totals">
 ${metric("Open PRs", sum("prCount"), `${sum("readyCount")} ready · ${sum("waitingCount")} waiting`, "pulls")}
 ${metric("Blocked PRs", blocked, q.repo ? (blocked ? "Requires action" : "None blocked") : `Across ${count(rows.filter((r) => r.blockedCount).length)}`, "pulls", blocked ? "Blocked" : "", blocked ? "danger" : "")}
 ${metric("Ready issues", incomplete ? ready || "Unknown" : ready, incomplete ? "Incomplete coverage" : q.repo ? "Open and ready" : count(rows.filter((r) => r.openReadyIssues).length), "repositories", !q.repo && sum("openReadyIssues") ? "Ready issues" : "")}
 ${metric("PRs / limit", `${used} / ${max}`, limit, "repositories", over && !q.repo ? "Over limit" : "", over ? "warn" : "")}
 </div>`;
}
function priorities(vm: Model, q: Query) {
  const all = alertsFor(vm, q);
  const list = all.filter((a) => q.repo || a.severity === "high").slice(0, 3);
  const body = list
    .map((a) => {
      const tone =
        a.severity === "high"
          ? "danger"
          : a.severity === "medium"
            ? "warn"
            : "neutral";
      const scope =
        a.repository && a.repository !== "fleet"
          ? shortName(vm, a.repository)
          : "Combined";
      return `<a class="finding" href="${target(q, "alerts", { open: a.id, q: a.id })}#results">${show(badge(a.severity, tone))}
 <span><b>${esc(alertTitle(a))}</b><small>${esc(scope)} · ${esc(categoryName(a.category))}</small></span><span aria-hidden="true">›</span></a>`;
    })
    .join("");
  return section(
    q.repo ? "Repository alerts" : "High priority alerts",
    target(q, "alerts"),
    `All alerts (${all.length})`,
    body ||
      `<p class="note">${q.repo ? "No directly attributed alerts." : "No high priority alerts reported."}</p>`,
  );
}
function delivery(vm: Model, q: Query) {
  const score = vm.dodScorecard;
  const rows = score.items.filter((t) => t.status === "fail");
  if (!rows.length) return "";
  const body = rows
    .slice(0, 3)
    .map(
      (t) =>
        `<a href="${target(q, "targets", { open: t.id })}#results"><span>${esc(t.label)}</span><b class="danger">${esc(t.currentValue)}</b></a>`,
    )
    .join("");
  return section(
    "Delivery targets",
    target(q, "targets", { filter: "fail" }),
    `${score.failedCount} of ${score.totalCount} failed`,
    `<div class="facts">${body}</div>`,
  );
}
export function overview(vm: Model, q: Query) {
  if (!vm.snapshot.status.repositories.length)
    return `<h1>Repository health</h1><p class="empty-state">${vm.snapshot.collector?.cycleCount === 0 ? "Initializing. Refresh after the first collection." : "No repository data yet."} <a href="${target(q, "collection")}">Check data collection</a></p>`;
  const listing = q.repo ? pulls(vm, q) : repositories(vm, q);
  const active = listing.rows.filter(
    (r) => q.repo || r.filter?.includes("Open PRs"),
  );
  const body = active.length
    ? table(q, listing, active.slice(0, 5))
    : '<p class="note">No open pull requests.</p>';
  return (
    summary(vm, q) +
    priorities(vm, q) +
    section(
      q.repo ? "Pull requests" : "Active repositories",
      target(q, q.repo ? "pulls" : "repositories"),
      (q.repo ? "All pull requests" : "All repositories") +
        " (" +
        listing.rows.length +
        ")",
      body,
    ) +
    (q.repo ? "" : delivery(vm, q))
  );
}
