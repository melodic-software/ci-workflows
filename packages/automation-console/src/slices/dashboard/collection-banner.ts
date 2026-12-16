/**
 * Live collection banner and controls for the monitor page. Zero I/O: the forms post to
 * the loopback server's `/settings` route, which owns validation and persistence.
 */

import type { DashboardViewModel as Model } from "./dashboard-model.ts";
import { type Query, url } from "./query.ts";
import { escapeHtml as esc } from "./section-renderers.ts";

const INTERVAL_CHOICES_SEC = [30, 60, 120, 300, 600, 900, 1800, 3600];

function intervalLabel(sec: number): string {
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  if (sec % 60 === 0) return `${sec / 60} min`;
  return `${sec} s`;
}

function utc(iso: string): string {
  return iso.replace("T", " ").replace(/(\.\d+)?Z$/u, " UTC");
}

function settingsForm(q: Query, body: string, csrfToken?: string): string {
  const csrfField = csrfToken
    ? `<input type="hidden" name="_csrf" value="${esc(csrfToken)}">`
    : "";
  return `<form method="post" action="/settings"><input type="hidden" name="return" value="${url(q)}">${csrfField}${body}</form>`;
}

/**
 * Render the always-visible banner shown while collection is switched off or waiting
 * for the GitHub API budget; returns an empty string while collection is active.
 */
export function collectionBanner(
  vm: Model,
  q: Query,
  live: boolean,
  csrfToken?: string,
): string {
  const c = vm.collection;
  if (!c || c.state === "active") return "";
  const collected = vm.snapshot.collector?.completedAt;
  const age = collected
    ? ` The data shown was collected ${esc(utc(collected))}.`
    : " No data has been collected yet.";
  const title =
    c.state === "paused"
      ? "Disconnected: collection is off"
      : "Paused: GitHub API budget reserve";
  const action =
    c.state === "paused" && !live
      ? settingsForm(
          q,
          `<button name="enabled" value="on">Turn collection on</button>`,
          csrfToken,
        )
      : "";
  return `<section class="collection-banner" role="status" data-collection="${c.state}"><strong>${title}</strong><p>${esc(c.message)}${age}</p>${action}</section>`;
}

/**
 * Render the on/off switch, poll interval choice, and a return to configured defaults
 * when the current values were set in the app.
 */
export function collectionControls(
  vm: Model,
  q: Query,
  csrfToken?: string,
): string {
  const c = vm.collection;
  if (!c) return "";
  const current = Math.round(c.pollIntervalMs / 1000);
  const choices = INTERVAL_CHOICES_SEC.includes(current)
    ? INTERVAL_CHOICES_SEC
    : [...INTERVAL_CHOICES_SEC, current].sort((a, b) => a - b);
  const options = choices
    .map(
      (sec) =>
        `<option value="${sec}"${sec === current ? " selected" : ""}>${intervalLabel(sec)}</option>`,
    )
    .join("");
  const toggle = c.enabled
    ? `<button name="enabled" value="off">Turn collection off</button>`
    : `<button name="enabled" value="on">Turn collection on</button>`;
  const reset =
    c.source === "app"
      ? settingsForm(
          q,
          `<button name="reset" value="1" title="Discard the values set here and use the configured defaults">Use configured defaults</button>`,
          csrfToken,
        )
      : "";
  return `<div class="collection" data-collection="${c.state}">${settingsForm(q, toggle, csrfToken)}${settingsForm(
    q,
    `<label>Collect every<select name="interval">${options}</select></label><button>Save interval</button>`,
    csrfToken,
  )}${reset}</div>`;
}
