# `repository-checks` Capability

Typed TypeScript facade over the synced `melodic-software/standards` policy-ratchets engine plus static-analysis output parsers and parallel check outcome aggregation.

## Modules

- `standards/`: Read-only sync-managed mirror of `melodic-software/standards` (`components/policy-ratchets/` and `components/bidi-unicode/`). Single source of truth for policy-ratchet defaults (`policy.json`), BiDi/UTF-8 scanning, cross-language can't-fail test audits, context budgets, parameter ceilings, deep parent traversal checks, workflow structural ratchets, and diff-scoped surviving-mutant reporting. Never edit directly; update via `melodic-software/standards` sync.
- `policy-ratchets.ts`, `policy-ratchet-types.ts`, & `standards-policy-ratchets.d.ts`: Thin typed TypeScript adapter delegating to `standards/components/policy-ratchets/lib/{evaluator,code-scanners,workflow-scanners}.mjs` and rendering `StageReport` / step-summary markdown (`evaluatePolicyRatchets`, `summarizePolicyRatchets`, `resolvePolicyRatchetSettings`).
- `static-analysis.ts`, `static-analysis-parsers.ts`, & `static-analysis-parsers-extra.ts`: Normalized JSON/text parsers and shrinking-ratchet evaluation for `osv-scanner`, `biome`, `ruff`, `knip`, `vulture`, `ast-grep`, `golangci`, `ty`, `hadolint`, `yamllint`, and `tombi`.
- `checks-summary.ts`: Parallel check step aggregation for `run-checks` (`DEFAULT_PARALLEL_CHECK_IDS`, `evaluateChecksOutcome`).

## Contracts

- Imports shared modules strictly through `#shared/kernel/index.ts`, `#shared/configuration/index.ts`, `#shared/presentation/index.ts`, and `#shared/runtime/index.ts`.
- Never imports peer capability slices (`diff-partitioning`, `pull-request-review`).
