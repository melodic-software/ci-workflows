# automation-console Feature Map & Invariants

Living contract for `@melodic-software/automation-console` HTTP endpoints, UI sections, KPI definitions, and verification invariants.

## HTTP Endpoints

All routes are served exclusively over IPv4 loopback (`127.0.0.1`) with `Cache-Control: no-store`, strict CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and Host-header DNS rebinding validation (`421` on mismatch). Routes accept `GET` / `HEAD` only (other methods return `405`), except `POST /settings` on a live server (see [Collection controls](#collection-controls)).

| Route | Content-Type | Purpose |
| --- | --- | --- |
| `/` | `text/html; charset=utf-8` | Primary self-contained Repository automation dashboard |
| `/index.html` | `text/html; charset=utf-8` | Alias for `/` |
| `/trends.html` | `text/html; charset=utf-8` | Canonical trends alias rendering the same live dashboard |
| `/api/state` | `application/json; charset=utf-8` | Full `DashboardViewModel` (`schemaVersion: 1`, `collection` (live collection state, `null` offline), `stages`, `dodScorecard`, `kpiCards`, `validationChecks`, `repoConventions`, `spendBreakdown`, `wasteSummary`, `snapshot` including `mainRedDurationMs`, `mainRedByRepo`, and `bottlenecks.kpiRollup` with `totalCacheCreationTokens`, `spendByCategory`, `spendByLane`, `spendByCredential`, `spendByModel`, and `wasteSummary`) |
| `/api/bottlenecks` | `application/json; charset=utf-8` | `BottlenecksReport` (`schemaVersion: 1`, `kpiRollup`, `bottlenecks`, `mainRedDurationMs`, `mainRedByRepo`, `runnerQueueWait`, `spendBreakdown`, `wasteSummary`) |
| `/api/status` | `application/json; charset=utf-8` | `FleetStatusReport` with per-repository coverage, PRs and limits |
| `/api/traces` | `application/json; charset=utf-8` | `TraceQueryReport` correlated OTLP spans and lane outcomes |
| `/api/worktrees` | `application/json; charset=utf-8` | `WorktreeAuditReport` read-only local git worktree audit (or `null`) |
| `/healthz`, `/api/health` | `application/json; charset=utf-8` | Liveness, initialization state (`initializing`, `cycleCount`), `collection` state, rate-limit budget, and collector metadata |
| `POST /settings` | `303` redirect | Live servers only: switch collection on or off, set the poll interval, or return to configured defaults |

## Collection controls

A live server collects on a timer that can be switched off or slowed down without a restart.

- **Configured defaults**: `--interval` / `--interval-ms`, then `AUTOMATION_CONSOLE_INTERVAL` (seconds), then the `--config` file's `pollIntervalMs`, then 60 s. `AUTOMATION_CONSOLE_ENABLED` (`on` / `off`) or the config file's `enabled` sets whether collection starts on. `--budget-reserve`, `AUTOMATION_CONSOLE_BUDGET_RESERVE`, or the config file's `budgetReserve` sets the reserve (default 2000).
- **App changes**: The overview's controls post to `/settings`: turn collection off or on, choose an interval from 30 s to 1 h, or **Use configured defaults**. Changes take effect at once and persist in `settings.json` beside the artifact cache, overriding configured defaults across restarts until reset. `POST /settings` accepts only `application/x-www-form-urlencoded` bodies up to 2 KB, refuses a foreign `Origin` or a `Sec-Fetch-Site` other than `same-origin` with `403`, and redirects only to paths on this server.
- **Paused banner**: While collection is off (`paused`) or waiting for the budget reserve (`budget-reserve`), every page shows a banner under the toolbar with the reason and the age of the data shown, and `/api/state` and `/healthz` report the same `collection` object (`state`, `enabled`, `pollIntervalMs`, `budgetReserve`, `source`, `message`, optional `resumeAt`).
- **Budget reserve**: Before each request, the client refuses to spend the REST or GraphQL pool below the reserve (capped at half the window's limit) until the window resets. A cycle that starts below the reserve is skipped and logged.
- **Cycle log**: Each live cycle writes one line to stderr: `automation-console: cycle v1 cycle=<n> outcome=ok|partial requests=<sent this cycle> not_modified=<304 hits this cycle> rest_remaining= rest_limit= rest_reset= graphql_remaining= graphql_limit= graphql_reset= errors= duration_ms= interval_s=`. Skipped and failed cycles and settings changes write `cycle v1 outcome=skipped|failed ...` and `settings v1 ...` lines.
- **ETag cache persistence**: Conditional-request ETags and bodies persist in `etag-cache.json` beside the artifact cache (atomic write at cycle end and on stop), so the first cycle after a restart answers from `304` responses, which do not count against the GitHub rate limit.

## Live monitor

The overview lists active repositories, high priority alerts, and failed delivery targets. Select a repository to apply that scope across topics. A combined report requires an explicit return to all repositories. Collection errors appear above the selected view.

- Historical totals include this collector's eligible cached artifacts. Two machines can report identical open PRs and different historical costs or check counts. Compare each total with its own snapshot and avoid adding overlapping histories together.
- GET forms and links carry `view`, `repo`, `q`, `filter`, `group`, `open`, `page`, and `size` (6, 12, 24 or 48 rows). Searches match all words across visible cells and record details. The API is unfiltered.
- Appearance uses `theme` (auto, light, dark), `type` (sans, serif, mono), `accent` (green, blue, orange, gray), `signals` (palette, semantic), and `spacing` (regular, compact, relaxed). The first value is the default unless the server sets a theme. The palette covers backgrounds, text, controls, and charts. Status colors match it by default. Choose **Red, yellow and green** for failures, warnings, and successes. Labels and shapes distinguish states in both modes. Bookmark a URL to retain preferences. Inspection is manual. `live=1` opts into automatic reloads only on the overview without editable controls. `pause=1` always disables reloads. Collector polling continues independently unless collection is switched off.
- Add a topic to `dashboard/query.ts` and register its listing in `dashboard/monitor.ts`. A listing reads the normalized view model and declares whether it requires combined data. Source adapters and collection stay outside the renderer.

## Full report and static export

Rendered in deterministic top-to-bottom order with zero external scripts, zero CDNs, and inline SVG visualizations:

1. **Header & Live Controls**: Title, subtitle, observed timestamp, fleet totals, overall tone badge, optional `<meta http-equiv="refresh">`, and links to `/`, `/api/state`, and `/healthz`.
2. **Live Validation & Health Checks**: 8 checks (`auth-token`, `repo-discovery`, `rate-limit`, `collector-health`, `config-conventions`, `pr-age`, `telemetry-freshness`, `unattended-merge`).
3. **Program DoD Scorecard (`control-hub#39`)** (`data-section="dod-scorecard"`): 6 exit-criteria KPI cards with overall `Pass`, `Fail`, and `Pending` counters.
4. **Automation stages**: All 7 active stages in canonical order (`intake`, `dossier`, `work`, `pr-pipeline`, `unblock`, `merge`, `sweep`) plus inline SVG pipeline chart.
5. **KPI Scorecard**: 10 metric cards with inline SVG meter bars, stacked PR distribution bar, and history sparklines (`token-usage` includes `In / Out / CacheRead / CacheCreate`, USD, and `Automation / Evals / Maint` split).
6. **Quota, Spend & Waste Breakdown** (`data-section="spend-waste"`): Category split (`Automation`, `Evals`, `Maintenance`), waste and loop diagnostics (`max-turns` hits/cost, fallback handoffs/cost, failed-run spend, top `handoffReasons`), Spend by Lane table, and Spend by Credential / Spend by Model tables.
7. **Repo Conventions & Stage Coverage (`automation.json`)** (`data-section="repo-conventions"`): Per-repo config validity, enabled stages, work admission watermarks, default harness, configured reviewers, and execution mode.
8. **Repository status**: Per-repo open PR count, next PR, ready/wait/blocked counts, CI regressions, open PRs relative to limits, open ready issues, and oldest PR age.
9. **Active Bottlenecks & PR-Age Alerts** (`data-section="bottlenecks"`): Severity-ranked findings (`high`, `medium`, `low`) covering KPI breaches, `max-turns` and fallback-handoff waste spikes, sustained runner queue wait, `main`-red attribution, aging PRs, and blocked/draft PRs.
10. **Micro Perf-Budget Top Offenders** (`data-section="perf-offenders"`): Top 10 slowest checks/jobs exceeding execution `perfBudget.budgetMs`, with duration, overage, and sanitized external run link.
11. **Correlated Traces** (`data-section="traces"`): Newest 60 correlated spans deduplicated by `(traceId, spanId)` (with full dataset pointer to `/api/state`).
12. **Worktree Audit (Read-Only)** (`data-section="worktrees"`): Top 50 actionable-first local worktrees (`dirty`, `locked`, `prunable`, `stale`, `detached`).

## KPI Definitions

### Program DoD Scorecard (6 Exit KPIs)

- **End-to-end lead time (`e2e-lead-time`)**: Target `p50 < 45m / p90 < 3h` over merged PRs (`created_at -> merged_at`).
- **Failed and repeated PR checks (`pr-ci-reliability`)**: Target `raw fail < 15% & circular holds 0` combining `pr-pipeline` stage run failure rate and `prCiHoldChurn.rechecksAfterHold`.
- **Queue removals and main branch failures (`merge-queue-health`)**: Target `MQ eviction < 5% & main red < 15m/7d`. Tracks merge-queue gate workflows via denylist and 7-day contiguous default-branch failure-to-recovery intervals with per-repo `mainRedByRepo` attribution (`[{ repository, durationMs, intervals }]`, sorted descending by `durationMs`). Fails closed (`pending`) when 7-day history coverage is incomplete.
- **Peak GitHub API use (`github-token-peak`)**: Target `peak < 50%` peak GitHub REST/GraphQL rate-limit utilization ratio.
- **Autonomous Merge Share (`autonomous-merge-share`)**: Target `>= 98% (lane-eligible)`. Gates on `laneEligibleAutonomousMergeShare` (autonomous/bot PRs merged without manual intervention divided by lane-eligible PRs, excluding human-authored PRs from the denominator) while surfacing all-PR autonomous merge share and excluded human-authored count as informational detail.
- **Ready issues and high alerts (`issue-burndown`)**: Target `0 open ready issues / 0 high alerts` across monitored repositories.

### Execution Check duration budget vs Runner Queue Wait

- **Perf Budget (`perfBudget`)**: Measures actual job execution duration (`execDurationMs = Math.max(0, updatedMs - runStartedMs)`) against `budgetMs` (default `300_000ms` / 5m) after deduplicating OTel `checks` lane-outcomes against matching workflow runs.
- **Runner Queue Wait (`runnerQueueWait`)**: Measures runner dispatch wait (`queueWaitMs = Math.max(0, runStartedMs - createdMs)`) separately from job execution so queue delays never inflate `perfBudget`. Emits `kpi-runner-queue-wait` bottleneck when sustained queue wait exceeds `300_000ms` (5m) (at least 2 breaching runs or `p50 > 300_000ms`).

### Telemetry Collection & Spend/Waste Coverage

- **Paginated OTel Artifacts & Disk Cache**: Paginates `/actions/artifacts?per_page=100&page=<n>` up to 10 pages (stopping early on expired or pre-cutoff pages, default cap 200 cold artifacts per repo) with ETag 304 caching and a bounded JSONL disk cache (`$XDG_STATE_HOME/automation-console/artifact-cache.jsonl` or `~/.local/state/automation-console/artifact-cache.jsonl`, max 400 entries per repository and 6000 in total; when the total is full, the repository holding the most entries gives up its oldest, so one busy repository cannot evict the others; 7-day TTL, atomic write, disabled in tests unless `cacheFilePath` is passed).
- **AI Eval & Maintenance Workflows**: Maps `pr-run-plugin-evals`, `upstream-apply-changelog`, `run-mutation-tests`, `tidy-code`, `scan-architecture`, `measure-skill-edit`, `file-demotion-issues`, and `analyze-telemetry` into `spendByCategory` (`evals`, `maintenance`) and `spendByLane` without altering the 7 core automation lifecycle stages.
- **Span Deduplication**: Correlated traces deduplicate paired OTLP `resourceSpans` and `lane-outcome` records sharing `(traceId, spanId)` so stage duration samples never double.

### KPI Scorecard Cards (10 Cards)

`e2e-lead-time`, `autonomous-merge`, `wip-conwip`, `ci-hold-churn`, `merge-queue`, `token-usage`, `perf-budget`, `open-prs-blockers`, `rate-limit-headroom`, and `skip-repeat`.

## Architectural & Runtime Invariants

- **Pure vs I/O slices**: `shared/` and pure slices (`watch-pr`, `status`, `bottlenecks`, `dashboard`, `trace`) stay strictly zero-I/O (zero Node builtins, zero `fetch()`).
- **Vertical slice isolation**: Cross-slice imports target only `shared/` or `slices/<target>/index.ts`; zero external workspace or relative cross-package imports; zero circular imports.
- **Standalone execution**: Mirrored `schemas/v1/*.schema.json` + pure `src/shared/contracts/` keep runtime and tests 100% self-contained with zero `node_modules` dependency; keep `bin/automation-console.mjs` as a 5-line ESM entrypoint shim into native `.ts`.
- **Size budgets**: Every `src/` module stays strictly `< 400 LOC`; every file in the package stays `<= 1000` lines.
- **Rendering safety & CSP**: Strict HTML escaping on all dynamic fields, sanitized URL schemes (`https:`, `http:`, single-leading-slash relative paths), zero `<script>` tags on static reports, external `<script src="/app.js" defer>` (`script-src 'self'`) on the live loopback UI, zero `NaN` or `undefined` strings, zero em-dashes (`U+2014`).
- **Live SSE, Artifacts & HIL routes**: Loopback-only (`127.0.0.1` / `::1`) server with strict `Host`/`Origin` + per-session `X-Console-Token` CSRF guards, `GET /api/events` SSE live updates + heartbeats, `/api/runs/:id/{transcript,result}` secret-scrubbed artifact inspection, and opt-in allowlisted `POST /api/hil/{dispatch,signal}` via `execFile('gh', ..., { shell: false })`.
- **Live verification gate**: Run `npm --workspace=@melodic-software/automation-console run verify -- --url http://127.0.0.1:8775` (or `node scripts/verify-live.ts --url http://127.0.0.1:8775`) to verify HTTP 200, valid JSON schemas, `Pending: 0`, zero `NaN`/`undefined`, and bounded response latency across `/`, `/trends.html`, `/api/state`, and `/api/bottlenecks`.

## Interpreting coverage

- The collector reads up to 50 open PRs in descending update order, 100 check runs, 100 review threads or 100 fallback reviews per PR, and five pages of 100 open issues with ten fields each. Review results require the same PR and head revision. Unverified results cannot establish readiness. Use the next collection to retry. An unchanged limit can continue to exclude older records.
- Check repository `gaps`, `stale`, `lastSuccessAt` and `defaultLimit` before relying on counts. Existing numeric fields retain their shape. An unknown ready count can have a numeric placeholder of zero. PRs include drafts. They do not establish admission, claims or available capacity. A configured stage does not establish permission.
- The collector records start, completion, last successful collection, elapsed milliseconds per step, cache size in entries and `historyLimits`. The latter lists sources limited by paging or download budgets. General runs cover 50 entries, dedicated workflows 10, closed PRs 30, main branch up to five pages, and artifacts the configured search and download limits. Historical usage totals can overlap across machines. Compare run and attempt IDs before aggregating.
- Every JSON route ignores dashboard filters and scrubs sensitive tokens/secrets before output. HIL dispatch/signal writes remain fail-closed unless repositories are explicitly allowlisted.
