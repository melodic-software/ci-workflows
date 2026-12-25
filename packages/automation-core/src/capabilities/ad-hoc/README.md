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

- `readonly`: emits canonical `result.json` + `report.md` artifacts; creates zero branches, issues, or PRs.
- `draft-pr`: opens a Draft PR only when a verified patch clears all policy and benchmark gates.
