import assert from "node:assert/strict";
import { test } from "node:test";

import type { CollectionStatus } from "../../shared/types.ts";
import { analyzeBottlenecks } from "../bottlenecks/index.ts";
import { computeFleetStatus } from "../status/index.ts";
import { queryTraces } from "../trace/index.ts";
import { type DashboardSnapshot, startDashboardServer } from "./index.ts";

const OBSERVED_AT = "2026-12-13T19:00:00Z";
const FORM = { "content-type": "application/x-www-form-urlencoded" };

function snapshot(collection: CollectionStatus | undefined): DashboardSnapshot {
  return {
    status: computeFleetStatus([], { observedAt: OBSERVED_AT }),
    bottlenecks: analyzeBottlenecks({ observedAt: OBSERVED_AT }),
    traces: queryTraces([], { observedAt: OBSERVED_AT }),
    collector: {
      discoveryMode: "org",
      org: "acme",
      pollIntervalMs: 300_000,
      cycleCount: 4,
      completedAt: OBSERVED_AT,
      errors: [],
      ...(collection ? { collection } : {}),
    },
  };
}

const PAUSED: CollectionStatus = {
  state: "paused",
  enabled: false,
  pollIntervalMs: 300_000,
  budgetReserve: 2000,
  source: "app",
  message: "Collection is switched off.",
};

test("POST /settings is refused with 405 when no collection control is wired", async () => {
  const server = await startDashboardServer({
    getSnapshot: () => snapshot(undefined),
  });
  try {
    const res = await fetch(`${server.url}/settings`, {
      method: "POST",
      headers: FORM,
      body: "enabled=off",
    });
    assert.equal(res.status, 405);
  } finally {
    await server.close();
  }
});

test("POST /settings applies same-origin form posts with valid CSRF and refuses missing/bad CSRF or cross-site ones", async () => {
  const applied: unknown[] = [];
  const server = await startDashboardServer({
    getSnapshot: () => snapshot(PAUSED),
    updateCollection: (change) => {
      if (
        change.pollIntervalMs !== undefined &&
        change.pollIntervalMs < 30_000
      ) {
        throw new RangeError("interval must be 30 s to 1 h");
      }
      applied.push(change);
    },
  });
  const post = (headers: Record<string, string>, body: string) =>
    fetch(`${server.url}/settings`, {
      method: "POST",
      redirect: "manual",
      headers: { ...FORM, ...headers },
      body,
    });
  try {
    const sessionRes = await fetch(`${server.url}/api/session`);
    assert.equal(sessionRes.status, 200);
    const session = (await sessionRes.json()) as { readonly csrfToken: string };
    const token = session.csrfToken;
    assert.equal(typeof token, "string");
    assert.ok(token.length >= 16);

    const html = await (await fetch(`${server.url}/`)).text();
    const csrfMatch = html.match(/name="_csrf" value="([^"]+)"/u);
    assert.ok(csrfMatch?.[1], "live HTML /settings form must include _csrf");
    assert.equal(csrfMatch[1], token);

    const missingCsrf = await post(
      { origin: server.url, "sec-fetch-site": "same-origin" },
      "enabled=off",
    );
    assert.equal(missingCsrf.status, 403);

    const badHeaderCsrf = await post(
      {
        origin: server.url,
        "sec-fetch-site": "same-origin",
        "x-console-token": "wrong-token",
      },
      "enabled=off",
    );
    assert.equal(badHeaderCsrf.status, 403);

    const badFormCsrf = await post(
      { origin: server.url },
      "enabled=off&_csrf=wrong-token",
    );
    assert.equal(badFormCsrf.status, 403);

    const okViaHeader = await post(
      {
        origin: server.url,
        "sec-fetch-site": "same-origin",
        "x-console-token": token,
      },
      "enabled=off&return=%2F%3Frepo%3Dacme%252Fapp",
    );
    assert.equal(okViaHeader.status, 303);
    assert.equal(okViaHeader.headers.get("location"), "/?repo=acme%2Fapp");

    const intervalViaFormCsrf = await post(
      {},
      `interval=300&return=%2F%2Fevil.example&_csrf=${encodeURIComponent(token)}`,
    );
    assert.equal(intervalViaFormCsrf.status, 303);
    assert.equal(intervalViaFormCsrf.headers.get("location"), "/");

    const reset = await post(
      { origin: server.url, "x-console-token": token },
      "reset=1",
    );
    assert.equal(reset.status, 303);
    assert.deepEqual(applied, [
      { enabled: false },
      { pollIntervalMs: 300_000 },
      { reset: true },
    ]);

    const crossOrigin = await post(
      { origin: "http://evil.example", "x-console-token": token },
      "enabled=off",
    );
    assert.equal(crossOrigin.status, 403);
    const crossSite = await post(
      { "sec-fetch-site": "cross-site", "x-console-token": token },
      "enabled=off",
    );
    assert.equal(crossSite.status, 403);
    const json = await fetch(`${server.url}/settings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-console-token": token,
      },
      body: JSON.stringify({ enabled: "off" }),
    });
    assert.equal(json.status, 415);
    assert.equal(
      (await post({ "x-console-token": token }, "interval=abc")).status,
      400,
    );
    assert.equal(
      (await post({ "x-console-token": token }, "interval=5")).status,
      400,
    );
    assert.equal(
      (await post({ "x-console-token": token }, "enabled=maybe")).status,
      400,
    );
    assert.equal(
      (await post({ "x-console-token": token }, "x".repeat(4096))).status,
      413,
    );
    assert.equal(applied.length, 3);
  } finally {
    await server.close();
  }
});

test("a paused monitor shows a disconnected banner in HTML, /api/state, and /healthz", async () => {
  const server = await startDashboardServer({
    getSnapshot: () => snapshot(PAUSED),
    renderOptions: { refreshIntervalSec: 60 },
    updateCollection: () => {},
  });
  try {
    const html = await (await fetch(`${server.url}/`)).text();
    assert.match(
      html,
      /<section class="collection-banner" role="status" data-collection="paused"><strong>Disconnected: collection is off<\/strong>/u,
    );
    assert.match(
      html,
      /The data shown was collected 2026-12-13 19:00:00 UTC\./u,
    );
    assert.match(
      html,
      /<button name="enabled" value="on">Turn collection on<\/button>/u,
    );
    assert.match(html, /<button name="reset" value="1"/u);
    assert.match(html, /<option value="300" selected>5 min<\/option>/u);
    assert.match(html, /Auto-refresh every 300s/u);
    const liveHtml = await (await fetch(`${server.url}/?live=1`)).text();
    assert.match(liveHtml, /<meta http-equiv="refresh" content="300">/u);
    assert.match(liveHtml, /Disconnected: collection is off/u);
    assert.doesNotMatch(liveHtml, /<form method="post"/u);

    const state = (await (await fetch(`${server.url}/api/state`)).json()) as {
      readonly collection: {
        readonly state: string;
        readonly enabled: boolean;
      };
    };
    assert.equal(state.collection.state, "paused");
    assert.equal(state.collection.enabled, false);
    const health = (await (await fetch(`${server.url}/healthz`)).json()) as {
      readonly collection: { readonly state: string };
    };
    assert.equal(health.collection.state, "paused");
  } finally {
    await server.close();
  }
});

test("an active monitor shows no banner, and a budget-reserve pause names when collection resumes", async () => {
  let collection: CollectionStatus = {
    ...PAUSED,
    state: "active",
    enabled: true,
    source: "config",
  };
  const server = await startDashboardServer({
    getSnapshot: () => snapshot(collection),
    updateCollection: () => {},
  });
  try {
    const active = await (await fetch(`${server.url}/`)).text();
    assert.doesNotMatch(active, /<section class="collection-banner"/u);
    assert.match(
      active,
      /<button name="enabled" value="off">Turn collection off<\/button>/u,
    );
    assert.doesNotMatch(active, /name="reset"/u);

    collection = {
      ...collection,
      state: "budget-reserve",
      message: "GitHub API budget reserve: 1500 of 5000 rest requests left.",
      resumeAt: "2026-12-13T20:00:00.000Z",
    };
    const reserve = await (await fetch(`${server.url}/`)).text();
    assert.match(
      reserve,
      /data-collection="budget-reserve"><strong>Paused: GitHub API budget reserve<\/strong><p>GitHub API budget reserve: 1500 of 5000 rest requests left\./u,
    );
    const state = (await (await fetch(`${server.url}/api/state`)).json()) as {
      readonly collection: { readonly resumeAt?: string };
    };
    assert.equal(state.collection.resumeAt, "2026-12-13T20:00:00.000Z");
  } finally {
    await server.close();
  }
});
