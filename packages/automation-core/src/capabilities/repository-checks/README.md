# `repository-checks` Capability

Policy-ratchet defaults and reporting, static-analysis output parsers, and parallel check outcome aggregation.

## Modules

- `standards/components/policy-ratchets/policy.json`: the shipped ratchet limits, synced from `melodic-software/standards`. It stays a file here because the configuration defaults import it. Never edit it directly.
- `policy-ratchets.ts` & `policy-ratchet-types.ts`: `summarizePolicyRatchets` renders findings as `StageReport` / step-summary markdown. The engine that finds them is not here: `.github/actions/check-policy-ratchets` reads it from a standards checkout at run time and fails when it cannot.
- `static-analysis.ts`, `static-analysis-parsers.ts`, & `static-analysis-parsers-extra.ts`: Normalized JSON/text parsers and shrinking-ratchet evaluation for `osv-scanner`, `biome`, `ruff`, `knip`, `vulture`, `ast-grep`, `golangci`, `ty`, `hadolint`, `yamllint`, and `tombi`.
- `checks-summary.ts`: Parallel check step aggregation for `run-checks` (`DEFAULT_PARALLEL_CHECK_IDS`, `evaluateChecksOutcome`).

## Contracts

- Imports shared modules strictly through `#shared/kernel/index.ts`, `#shared/configuration/index.ts`, `#shared/presentation/index.ts`, and `#shared/runtime/index.ts`.
