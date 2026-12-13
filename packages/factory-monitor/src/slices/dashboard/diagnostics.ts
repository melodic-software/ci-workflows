import type { DashboardViewModel as Model } from "./dashboard-model.ts";
import { formatDurationMs as duration } from "./formatters.ts";
import { type Query, target } from "./query.ts";
import { badge, type Listing, type Row } from "./records.ts";
import {
  escapeHtml as esc,
  sanitizeExternalHref,
} from "./section-renderers.ts";
import { inScope, shortName } from "./work.ts";

export function slowChecks(vm: Model, q: Query): Listing {
  const report = vm.snapshot.bottlenecks;
  const finding = report.bottlenecks.find((a) => a.category === "perf-budget");
  const top = finding?.topOffenders ?? [];
  const budget = report.kpiRollup.perfBudget;
  return {
    columns: ["Job", "Elapsed", "Repository", "Over limit"],
    filter: "Repository",
    note: q.repo
      ? "Only jobs in the combined slowest checks list can be attributed."
      : `${budget.budgetBreaches} breaches across ${budget.checksCount} checks. ${top.length} job records available. Queue time is excluded.`,
    empty:
      budget.budgetBreaches > 0
        ? "No matching job details were reported."
        : "No budget breaches reported.",
    rows: top
      .filter((o) => inScope(q, o.repository))
      .map((o, index) => {
        const limit = o.budgetMs ?? finding?.threshold ?? budget.budgetMs;
        const url = sanitizeExternalHref(o.url);
        return {
          id: [o.repository, o.job, o.durationMs, index].join(":"),
          filter: o.repository,
          cells: [
            o.job,
            badge(duration(o.durationMs), "warn"),
            shortName(vm, o.repository),
            duration(Math.max(0, o.durationMs - limit)),
          ],
          fields: {
            Job: o.job,
            Repository: o.repository,
            "Execution (ms)": o.durationMs,
            "Limit (ms)": limit,
          },
          links: url
            ? `<a href="${esc(url)}" rel="noreferrer">View run</a>`
            : "",
        };
      }),
  };
}
export function mainBranch(vm: Model, q: Query): Listing {
  const data = vm.snapshot.mainRedByRepo;
  return {
    columns: ["Repository", "Current state", "Time failing", "Intervals"],
    filter: "Current state",
    note: "Reported default branch failures over seven days.",
    empty: "No failure intervals were reported for this scope.",
    rows: data
      .filter((r) => inScope(q, r.repository))
      .map((r) => {
        const status =
          r.currentlyRed === undefined
            ? "Unknown"
            : r.currentlyRed
              ? "Failing"
              : "Passing";
        return {
          id: r.repository,
          filter: status,
          cells: [
            shortName(vm, r.repository),
            badge(
              status,
              r.currentlyRed === undefined
                ? "neutral"
                : r.currentlyRed
                  ? "danger"
                  : "ok",
            ),
            duration(r.durationMs),
            r.intervals.length,
          ],
          fields: {
            Repository: r.repository,
            "Current state": status,
            "Time failing": duration(r.durationMs),
            "Next expiration": r.nextRollOffAt ?? "Not reported",
            ...Object.fromEntries(
              r.intervals.map((a, i) => [
                `Interval ${i + 1}`,
                `${a.startAt} to ${a.endAt}`,
              ]),
            ),
          },
        };
      }),
  };
}
export function traces(vm: Model, q: Query): Listing {
  const rows: Row[] = [];
  const data = vm.snapshot.traces.traces;
  for (const trace of data) {
    for (const s of trace.spans) {
      const repo =
        s.entityKind === "repo"
          ? s.entityId
          : trace.entityKind === "repo"
            ? trace.entityId
            : null;
      if (q.repo && (repo ? repo !== q.repo : !s.name.endsWith(`(${q.repo})`)))
        continue;
      const id = `${trace.traceId}/${s.spanId}`;
      const entity =
        [s.entityKind ?? trace.entityKind, s.entityId ?? trace.entityId]
          .filter(Boolean)
          .join(" #") || "Not reported";
      const tone =
        s.status === "failure"
          ? "danger"
          : s.status === "success"
            ? "ok"
            : "neutral";
      rows.push({
        id,
        filter: s.status,
        group: s.lane,
        cells: [s.name, badge(s.status, tone), entity, duration(s.durationMs)],
        fields: {
          Recorded: s.recordedAt,
          Entity: entity,
          Stage: s.stage,
          Workflow: s.lane,
          Outcome: s.status,
          Duration: duration(s.durationMs),
          "Trace ID": trace.traceId,
          "Span ID": s.spanId,
          Parent: s.parentSpanId ?? "Root",
        },
        links: `<a href="${target(q, "traces", { q: trace.traceId })}">Same trace</a>`,
      });
    }
  }
  rows.sort((a, b) =>
    String(b.fields.Recorded).localeCompare(String(a.fields.Recorded)),
  );
  return {
    columns: ["Span", "Outcome", "Entity", "Elapsed"],
    filter: "Outcome",
    group: "Workflow",
    rows,
    note: q.repo
      ? `${rows.length} spans explicitly name this repository. Unattributed spans are excluded.`
      : `${data.length} traces · ${rows.length} spans · newest first`,
    empty: "No matching trace spans were reported.",
  };
}
function matchesPath(vm: Model, path: string, repo: string) {
  const p = path.replaceAll("\\", "/");
  const short = shortName(vm, repo);
  return (
    p.endsWith(`/${repo}`) ||
    p.includes(`/worktrees/${short}/`) ||
    p.includes(`/worktrees/${repo.replaceAll("/", "-")}-`)
  );
}
export function worktrees(vm: Model, q: Query): Listing {
  const entries = vm.snapshot.worktrees?.entries ?? [];
  return {
    columns: ["Branch", "State", "Directory", "Commit"],
    filter: "State",
    note: q.repo
      ? "Matched by repository path or worktree directory. Unidentified paths are excluded."
      : "Local paths reported by this machine.",
    empty: vm.snapshot.worktrees
      ? "No matching worktrees."
      : "The collector did not provide a worktree report.",
    rows: entries
      .filter((t) => !q.repo || matchesPath(vm, t.path, q.repo))
      .map((t) => {
        const flags = (
          ["dirty", "locked", "stale", "detached"] as const
        ).filter((k) => t[k]);
        const path = t.path.replaceAll("\\", "/");
        return {
          id: t.path,
          filter: flags.length ? flags : ["clean"],
          cells: [
            t.branch || "Detached",
            badge(
              flags[0] ?? "clean",
              t.dirty ? "danger" : flags.length ? "warn" : "ok",
            ),
            path.split("/").at(-1) ?? path,
            t.headSha.slice(0, 8),
          ],
          fields: {
            Path: t.path,
            Branch: t.branch || "Detached",
            Commit: t.headSha,
            State: flags.join(", ") || "clean",
            Details: t.reasons.join(" · ") || "None",
          },
        };
      }),
  };
}
export function collection(vm: Model): Listing {
  return {
    columns: ["Check", "Result", "Value", "Evidence"],
    filter: "Result",
    note: "Collection checks describe data availability. Delivery targets are measured separately.",
    rows: vm.validationChecks.map((c) => ({
      id: c.id,
      cells: [c.label, badge(c.status, c.tone), c.value, c.detail],
      filter: c.status,
      fields: {
        Check: c.id,
        Value: c.value,
        Details: c.detail,
        Observed: vm.observedAt,
      },
    })),
  };
}
export function sources(): Listing {
  const endpoints = [
    ["/api/state", "All reports and scores"],
    ["/api/status", "Repository and pull request status"],
    ["/api/bottlenecks", "Alerts and costs"],
    ["/api/traces", "Trace spans and outcomes"],
    ["/api/worktrees", "Local worktrees"],
    ["/healthz", "Collector health and budget"],
  ];
  return {
    columns: ["Endpoint", "Format", "Contents"],
    note: "Read-only data from this monitor. Opening an endpoint displays its unfiltered response.",
    rows: endpoints.map(([route = "", label = ""]) => ({
      id: route,
      cells: [route, "JSON", label],
      fields: { Endpoint: route, Methods: "GET, HEAD", Contents: label },
      links: `<a href="${route}">Open JSON</a>`,
    })),
  };
}
