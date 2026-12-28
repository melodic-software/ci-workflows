# `ad-hoc`

Parameterized capability for owner-dispatched and scheduled cloud runs (`ad-hoc-agent.yml`).

## Supported capabilities

- `simplify-code`: scoped behavior-preserving simplification
- `tidy-code`: targeted dead-code, duplication, and lint hygiene
- `scan-architecture`: boundary, layering, and contract review
- `doc-ablation`: remove stale or redundant prose that restates code
- `retro-audit`: audit recent delivery telemetry, harness friction, and recurring defects
- `perf-hill-climb`: benchmark-gated optimization (`>=10%` median speedup, `>=3σ`, `>=5` samples, `maxOpenPrs: 1`)
- `custom`: owner-authored bounded task instructions

## Modes

- `readonly`: emits canonical `result.json` + `report.md` artifacts with no shell tool; creates zero branches, issues, or PRs.
- `verify`: installs locked packages, runs verification commands inside a zero-egress sandbox (`readonly-verify` tool profile), and emits only `result.json` + `report.md` (zero edits, zero patch export, zero PRs). Repositories can opt out with `capabilities["ad-hoc-agent"].allowVerifyShell: false` in `automation.json`.
- `draft-pr`: opens a Draft PR only when a verified patch clears all policy and benchmark gates. Non-`perf-hill-climb` `draft-pr` runs execute concurrently (`perf-hill-climb` stays serialized per base branch to enforce `max_open_prs: 1`); open-PR admission caps are checked at preparation and are best-effort across concurrent `draft-pr` runs.
- `pr`: opens a ready-for-review PR (applying `needs-human` hold when requested or when external context is attached), serialized per capability and base branch.

## Upstream capability prompts

Canonical gardening procedures from `melodic-software/agent-prompts` are stored as SHA-pinned snapshots outside `src/capabilities/` at `packages/automation-core/prompts/upstream/` with integrity digests in `upstream.lock.json`. At dispatch time, `.github/actions/run-ad-hoc-agent-ops/prepare-prompts.mjs` verifies SHA-256 digests and byte lengths fail-closed and stages trusted `.automation-context/capability-instructions.md` for `doc-ablation`, `perf-hill-climb`, `retro-audit`, and `simplify-code` (while `ad-hoc.md` rules always take precedence).

- Refresh from a local checkout: `npm --prefix packages/automation-core run sync:upstream-prompts -- --source-dir <agent-prompts-path>`
- Refresh from a pinned commit over HTTPS: `npm --prefix packages/automation-core run sync:upstream-prompts -- --commit <40-hex-sha>`
- Offline integrity check: `npm --prefix packages/automation-core run verify:upstream-prompts`
