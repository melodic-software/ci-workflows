# factory-monitor Feature Map & Invariants

Living contract for `@melodic-software/factory-monitor` HTTP endpoints, UI sections, KPI definitions, and verification invariants.

## HTTP Endpoints

All routes are served exclusively over IPv4 loopback (`127.0.0.1`), read-only (`GET` / `HEAD` only; other methods return `405`), with `Cache-Control: no-store`, strict CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and Host-header DNS rebinding validation (`421` on mismatch).

| Route | Content-Type | Purpose |
| --- | --- | --- |
| `/` | `text/html; charset=utf-8` | Primary self-contained Factory Monitor dashboard |
| `/index.html` | `text/html; charset=utf-8` | Alias for `/` |
| `/lane-factory-trends.html` | `text/html; charset=utf-8` | Canonical trends alias rendering the same live dashboard |
| `/api/state` | `application/json; charset=utf-8` | Full `DashboardViewModel` (`schemaVersion: 1`, `stages`, `dodScorecard`, `kpiCards`, `validationChecks`, `repoConventions`, `snapshot` including `mainRedDurationMs` and `mainRedByRepo`) |
| `/api/bottlenecks` | `application/json; charset=utf-8` | `BottlenecksReport` (`schemaVersion: 1`, `kpiRollup`, `bottlenecks`, `mainRedDurationMs`, `mainRedByRepo`, `runnerQueueWait`) |
| `/api/status` | `application/json; charset=utf-8` | `FleetStatusReport` multi-repo PR frontier and WIP summary |
| `/api/traces` | `application/json; charset=utf-8` | `TraceQueryReport` correlated OTLP spans and lane outcomes |
| `/api/worktrees` | `application/json; charset=utf-8` | `WorktreeAuditReport` read-only local git worktree audit (or `null`) |
| `/healthz`, `/api/health` | `application/json; charset=utf-8` | Liveness, initialization state (`initializing`, `cycleCount`), rate-limit budget, and collector metadata |

## Dashboard UI Sections

Rendered in deterministic top-to-bottom order with zero external scripts, zero CDNs, and inline SVG visualizations:

1. **Header & Live Controls**: Title, subtitle, observed timestamp, fleet totals, overall tone badge, optional `<meta http-equiv="refresh">`, and links to `/`, `/api/state`, and `/healthz`.
2. **Live Validation & Health Checks**: 7 checks (`auth-token`, `repo-discovery`, `rate-limit`, `collector-health`, `config-conventions`, `pr-age`, `telemetry-freshness`).
3. **Program DoD Scorecard (`control-hub#39`)** (`data-section="dod-scorecard"`): 6 exit-criteria KPI cards with overall `Pass`, `Fail`, and `Pending` counters.
4. **Factory Lifecycle Stages**: All 7 active stages in canonical order (`intake`, `dossier`, `work`, `pr-pipeline`, `unblock`, `merge`, `sweep`) plus inline SVG pipeline chart.
5. **KPI Scorecard**: 10 metric cards with inline SVG meter bars, stacked PR distribution bar, and history sparklines.
6. **Repo Conventions & Stage Coverage (`.factory.json`)** (`data-section="repo-conventions"`): Per-repo config validity, enabled stages, CONWIP watermarks, default adapter, configured reviewers, and execution mode.
7. **Multi-Repo Fleet Status**: Per-repo open PR count, frontier PR, ready/wait/blocked counts, CI regressions, WIP utilization, open ready issues, and oldest PR age.
8. **Active Bottlenecks & PR-Age Alerts** (`data-section="bottlenecks"`): Severity-ranked findings (`high`, `medium`, `low`) covering KPI breaches, sustained runner queue wait, `main`-red attribution, aging PRs, and blocked/draft PRs.
9. **Micro Perf-Budget Top Offenders** (`data-section="perf-offenders"`): Top 10 slowest checks/jobs exceeding execution `perfBudget.budgetMs`, with duration, overage, and sanitized external run link.
10. **Correlated Traces** (`data-section="traces"`): Newest 60 correlated spans (with full dataset pointer to `/api/state`).
11. **Worktree Audit (Read-Only)** (`data-section="worktrees"`): Top 50 actionable-first local worktrees (`dirty`, `locked`, `prunable`, `stale`, `detached`).

## KPI Definitions

### Program DoD Scorecard (6 Exit KPIs)

- **E2E Lead Time (`e2e-lead-time`)**: Target `p50 < 45m / p90 < 3h` over merged PRs (`created_at -> merged_at`).
- **PR CI Fail & Circular Holds (`pr-ci-reliability`)**: Target `raw fail < 15% & circular holds 0` combining `pr-pipeline` stage run failure rate and `prCiHoldChurn.rechecksAfterHold`.
- **MQ Eviction & Main Red (`merge-queue-health`)**: Target `MQ eviction < 5% & main red < 15m/7d`. Tracks merge-queue gate workflows via denylist and 7-day contiguous default-branch failure-to-recovery intervals with per-repo `mainRedByRepo` attribution (`[{ repository, durationMs, intervals }]`, sorted descending by `durationMs`). Fails closed (`pending`) when 7-day history coverage is incomplete.
- **GITHUB_TOKEN Peak (`github-token-peak`)**: Target `peak < 50%` peak GitHub REST/GraphQL rate-limit utilization ratio.
- **Autonomous Merge Share (`autonomous-merge-share`)**: Target `>= 98% (lane-eligible)`. Gates on `laneEligibleAutonomousMergeShare` (autonomous/bot PRs merged without manual intervention divided by lane-eligible PRs, excluding human-authored PRs from the denominator) while surfacing all-PR autonomous merge share and excluded human-authored count as informational detail.
- **Org Issue Burn-Down (`issue-burndown`)**: Target `0 open ready issues / 0 high blockers` across monitored repositories.

### Execution Perf Budget vs Runner Queue Wait

- **Perf Budget (`perfBudget`)**: Measures actual job execution duration (`execDurationMs = Math.max(0, updatedMs - runStartedMs)`) against `budgetMs` (default `300_000ms` / 5m) after deduplicating OTel `checks` lane-outcomes against matching workflow runs.
- **Runner Queue Wait (`runnerQueueWait`)**: Measures runner dispatch wait (`queueWaitMs = Math.max(0, runStartedMs - createdMs)`) separately from job execution so queue delays never inflate `perfBudget`. Emits `kpi-runner-queue-wait` bottleneck when sustained queue wait exceeds `300_000ms` (5m) (at least 2 breaching runs or `p50 > 300_000ms`).

### KPI Scorecard Cards (10 Cards)

`e2e-lead-time`, `autonomous-merge`, `wip-conwip`, `ci-hold-churn`, `merge-queue`, `token-usage`, `perf-budget`, `open-prs-blockers`, `rate-limit-headroom`, and `skip-repeat`.

## Architectural & Runtime Invariants

- **Pure vs I/O slices**: `shared/` and pure slices (`watch-pr`, `status`, `bottlenecks`, `dashboard`, `trace`) stay strictly zero-I/O (zero Node builtins, zero `fetch()`).
- **Vertical slice isolation**: Cross-slice imports target only `shared/`, `slices/<target>/index.mjs`, or `@melodic-software/factory-core`; zero circular imports; zero relative cross-package imports.
- **Size budgets**: Every `src/` module stays strictly `< 400 LOC`; every file in the package stays `<= 1000` lines.
- **Rendering safety**: Strict HTML escaping on all dynamic fields, sanitized URL schemes (`https:`, `http:`, single-leading-slash relative paths), zero `<script>` tags, zero `NaN` or `undefined` strings, zero em-dashes (`U+2014`).
- **Live verification gate**: Run `npm --workspace=@melodic-software/factory-monitor run verify -- --url http://127.0.0.1:8775` (or `node scripts/verify-live.mjs --url http://127.0.0.1:8775`) to verify HTTP 200, valid JSON schemas, `Pending: 0`, zero `NaN`/`undefined`, and bounded response latency across `/`, `/lane-factory-trends.html`, `/api/state`, and `/api/bottlenecks`.
