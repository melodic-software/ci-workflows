# `repository-checks` Capability

Policy-ratchet reporting, static-analysis output parsers, and parallel check outcome aggregation.

## Modules

- `policy-ratchets.ts` & `policy-ratchet-types.ts`: `summarizePolicyRatchets` renders findings as `StageReport` / step-summary markdown. The engine that finds them, its limits and its validation of `checks.ratchets` are in `components/policy-ratchets` of `melodic-software/standards`; `.github/actions/check-policy-ratchets` runs it from a checkout and fails when it cannot. The configuration loader accepts `checks.ratchets` without reading it.
- `static-analysis.ts`, `static-analysis-parsers.ts`, `static-analysis-parsers-extra.ts`, & `static-analysis-language-parsers.ts`: Normalized JSON/text parsers and shrinking-ratchet evaluation for `osv-scanner`, `biome`, `ruff`, `knip`, `ast-grep`, `golangci`, `ty`, `hadolint`, `yamllint`, `tombi`, `gdscript`, `sqruff`, and `jq`.
- `checks-summary.ts`: Parallel check step aggregation for `run-checks` (`DEFAULT_PARALLEL_CHECK_IDS`, `evaluateChecksOutcome`).

## Contracts

- Imports shared modules strictly through `#shared/kernel/index.ts`, `#shared/configuration/index.ts`, `#shared/presentation/index.ts`, and `#shared/runtime/index.ts`.
