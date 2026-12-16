import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeBottlenecks } from "../bottlenecks/index.ts";
import { computeFleetStatus } from "../status/index.ts";
import { queryTraces } from "../trace/index.ts";
import {
  type DashboardSnapshot,
  renderDashboardHtml,
  startDashboardServer,
} from "./index.ts";

const observedAt = "2026-12-08T01:23:45Z";
function fixture(): DashboardSnapshot {
  const status = computeFleetStatus(
    Array.from({ length: 9 }, (_, i) => ({
      owner: i === 0 ? "one" : "two",
      repo: i <= 1 ? "common" : `unit-${i}`,
      observedAt,
      openReadyIssues: i,
      prs:
        i <= 1
          ? [
              {
                number: 17,
                headSha: String(i).repeat(40),
                baseRef: "main",
                state: "OPEN" as const,
                isDraft: false,
                mergeable: "MERGEABLE" as const,
                reviewDecision: "APPROVED" as const,
                checks: [
                  {
                    name: "CI Status",
                    kind: "check" as const,
                    state:
                      i === 0 ? ("SUCCESS" as const) : ("FAILURE" as const),
                  },
                ],
                unresolvedThreads: [],
                hadPreviousPassingCi: false,
                ownerGatePending: false,
              },
            ]
          : [],
    })),
  );
  const bottlenecks = analyzeBottlenecks({
    observedAt,
    events: [
      {
        kind: "perf-check",
        repository: "one/common",
        workflow: "test-job",
        durationMs: 420000,
        budgetMs: 370000,
      },
    ],
  });
  return { status, bottlenecks, traces: queryTraces([], { observedAt }) };
}
function render(query = ""): string {
  return renderDashboardHtml(
    fixture(),
    { refreshIntervalSec: 60 },
    new URLSearchParams(query),
  );
}
function main(html: string): string {
  return html.split("<main ")[1]?.split("<footer>")[0] ?? "";
}

test("the overview uses scoped counts and links, including duplicate repository names and PR numbers", () => {
  const both = main(render());
  assert.match(both, /2 of 9 repositories/u);
  assert.match(both, /one\/common/u);
  assert.match(both, /two\/common/u);
  const one = main(render("repo=one%2Fcommon"));
  assert.match(one, /Open PRs<\/span><strong class="">1</u);
  assert.match(one, /Blocked PRs<\/span><strong class="">0</u);
  assert.doesNotMatch(one, /two\/common|Requires action|Full report/u);
  assert.match(one, /repo=one%2Fcommon/u);
  const pulls = main(
    render("view=pulls&repo=two%2Fcommon&open=two%2Fcommon%2317"),
  );
  assert.match(pulls, /Head commit/u);
  assert.match(pulls, /1{40}/u);
  assert.doesNotMatch(pulls, /0{40}|one\/common/u);
  assert.match(
    main(render("view=models&repo=one%2Fcommon")),
    /View combined report/u,
  );
  assert.match(main(render("repo=missing")), /Repository unavailable/u);
});
test("all topic links render without scripts and retain preferences, search, page boundaries and pause", () => {
  const html = render(
    "theme=dark&type=mono&spacing=compact&accent=blue&signals=semantic&pause=1",
  );
  assert.doesNotMatch(html, /http-equiv="refresh"/u);
  const nav = html.split("<nav ")[1]?.split("</nav>")[0] ?? "";
  const matches = [...nav.matchAll(/href="\/\?([^"]+)"/gu)];
  assert.ok(matches.length >= 18);
  for (const [, link] of matches) {
    assert.ok(link);
    const page = render(link.replaceAll("&amp;", "&"));
    assert.match(
      page,
      /data-theme="dark" data-type="mono" data-accent="blue" data-spacing="compact" data-signals="semantic"/u,
    );
    assert.doesNotMatch(
      page,
      /http-equiv="refresh"|<script\b|\bundefined\b|\bNaN\b/iu,
    );
  }
  assert.match(main(render("view=repositories&page=200")), /7–9 of 9/u);
  assert.match(
    main(render("view=repositories&filter=Open+PRs&q=one%2Fcommon")),
    /1–1 of 1/u,
  );
  assert.match(
    main(render("view=repositories&q=missing")),
    /No matching records/u,
  );
  const input = render(
    "view=repositories&accent=bad&size=9999&q=%22%3E%3Cscript%3E",
  );
  assert.match(input, /data-accent="green"/u);
  assert.match(input, /&quot;&gt;&lt;script&gt;/u);
  assert.doesNotMatch(input, /<script>/u);
  assert.match(render("view=constructor"), /Repository health/u);
});
test("status colors follow the palette by default and can be changed independently", () => {
  const normal = render("view=configuration&accent=blue");
  assert.match(normal, /data-accent="blue"[^>]+data-signals="palette"/u);
  assert.match(normal, /Color palette<select name="accent">/u);
  assert.match(
    normal,
    /Status colors<select name="signals"><option value="palette" selected>Match palette/u,
  );
  assert.match(normal, /--tone-ok:var\(--accent\)/u);
  assert.match(normal, /--tone-warn:color-mix\(in srgb,var\(--accent\)/u);
  assert.match(normal, /--tone-danger:color-mix\(in srgb,var\(--accent\)/u);
  const semantic = render("view=repositories&accent=blue&signals=semantic");
  assert.match(semantic, /value="semantic" selected>Red, yellow and green/u);
  for (const form of semantic.matchAll(/<form[^>]*>([\s\S]*?)<\/form>/gu)) {
    assert.match(
      form[1] ?? "",
      /name="signals" value="semantic"|name="signals"><option/u,
    );
  }
  assert.match(semantic, /href="[^"]*page=2[^"]*signals=semantic/u);
  assert.match(semantic, /href="[^"]*signals=semantic[^"]*">Refresh now/u);
  assert.match(render("signals=other"), /data-signals="palette"/u);
});
test("budget overrides stay attached to jobs and missing detail does not erase breaches", () => {
  const sample = fixture();
  assert.match(main(render("view=slow")), /50\.0s/u);
  const missing = { ...sample.bottlenecks, bottlenecks: [] };
  const report = renderDashboardHtml({ ...sample, bottlenecks: missing });
  assert.match(report, /1 breach · job details unavailable/u);
  assert.doesNotMatch(report, /0 offenders/u);
});
test("filtered requests cannot replace the default page, and cache follows history and collector changes", async () => {
  const data = fixture();
  const errors = [
    { repository: "one/common", message: "first" },
    { repository: "two/common", message: "prior" },
  ];
  let snapshot: DashboardSnapshot = {
    ...data,
    history: [],
    collector: { discoveryMode: "configured", errors, cycleCount: 1 },
  };
  const server = await startDashboardServer({ getSnapshot: () => snapshot });
  try {
    const get = async (routePath: string): Promise<string> =>
      (await fetch(server.url + routePath)).text();
    assert.match(await get("/?view=alerts&accent=blue"), /data-accent="blue"/u);
    assert.match(
      await get("/?view=workflows"),
      /totals reflect records available to this collector/u,
    );
    assert.doesNotMatch(
      await get("/?view=pulls"),
      /totals reflect records available to this collector/u,
    );
    const base = await get("/");
    assert.match(base, /data-accent="green"/u);
    assert.match(base, /Repository health/u);
    assert.match(
      await get("/index.html?view=repositories&repo=two%2Fcommon"),
      /two\/common/u,
    );
    assert.equal(await get("/"), base);
    assert.match(await get("/api/state"), /prior/u);
    snapshot = {
      ...snapshot,
      collector: {
        discoveryMode: "configured",
        cycleCount: 1,
        errors: errors.map((e, i) => (i ? { ...e, message: "updated" } : e)),
      },
    };
    assert.match(await get("/api/state"), /updated/u);
    snapshot = { ...snapshot, history: [data.bottlenecks.kpiRollup] };
    const api = JSON.parse(await get("/api/state?repo=two%2Fcommon")) as {
      readonly snapshot: {
        readonly history: readonly unknown[];
        readonly status: { readonly repositories: readonly unknown[] };
      };
    };
    assert.equal(api.snapshot.history.length, 1);
    assert.equal(api.snapshot.status.repositories.length, 9);
  } finally {
    await server.close();
  }
});

test("inspection stays manual and automatic display mode has an exit and no form controls", () => {
  for (const query of [
    "",
    "pause=1&live=1",
    "view=alerts&live=1",
    "open=row&live=1",
    "q=draft&live=1",
  ]) {
    const html = render(query);
    assert.doesNotMatch(html, /http-equiv="refresh"/u);
    assert.match(html, /class="appearance"/u);
  }
  const live = render("live=1&accent=blue&repo=one%2Fcommon");
  assert.match(live, /<meta http-equiv="refresh" content="60">/u);
  assert.match(
    live,
    /href="[^"]*repo=one%2Fcommon[^"]*accent=blue[^"]*">Stop auto-refresh/u,
  );
  assert.doesNotMatch(live, /<form|<details|live=1/u);
  assert.match(main(render()), /view=repositories[^"]*open=two%2Fcommon/u);
});

test("coverage gaps survive normalization, remain inspectable and prevent a false zero", async () => {
  const sample = fixture();
  const status = computeFleetStatus([
    {
      owner: "one",
      repo: "common",
      observedAt,
      prs: [],
      gaps: [{ source: "Issues", reason: "Issue fields unavailable" }],
      defaultLimit: true,
    },
  ]);
  const collector = {
    discoveryMode: "configured" as const,
    errors: [],
    cycleCount: 1,
    startedAt: observedAt,
    completedAt: observedAt,
    durationsMs: { Total: 802 },
    historyLimits: [
      { repository: "one/common", message: "Workflows · 50 recent runs" },
    ],
  };
  const snapshot: DashboardSnapshot = {
    ...sample,
    status,
    collector,
  };
  const server = await startDashboardServer({ getSnapshot: () => snapshot });
  try {
    const page = await (
      await fetch(`${server.url}/?view=repositories&repo=one%2Fcommon`)
    ).text();
    assert.match(page, /Inspect collection/u);
    assert.match(page, /Ready issues<\/dt><dd>Unknown/u);
    assert.match(page, /default limit/u);
    const json = (await (await fetch(`${server.url}/api/state`)).json()) as {
      readonly snapshot: {
        readonly collector: {
          readonly durationsMs: { readonly Total: number };
        };
        readonly status: {
          readonly repositories: readonly {
            readonly gaps?: readonly { readonly source: string }[];
          }[];
        };
      };
      readonly dodScorecard: {
        readonly items: readonly {
          readonly id: string;
          readonly status: string;
        }[];
      };
    };
    assert.equal(json.snapshot.collector.durationsMs.Total, 802);
    assert.equal(
      json.snapshot.status.repositories[0]?.gaps?.[0]?.source,
      "Issues",
    );
    assert.equal(
      json.dodScorecard.items.find((i) => i.id === "issue-burndown")?.status,
      "pending",
    );
    const history = await (
      await fetch(`${server.url}/?view=collection&filter=History`)
    ).text();
    assert.match(history, /50 recent runs/u);
    assert.doesNotMatch(page, /Automation Monitor|Work enabled/u);
  } finally {
    await server.close();
  }
});
