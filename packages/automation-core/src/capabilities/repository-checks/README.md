# `repository-checks` Capability

Pure-TypeScript repository quality, static-analysis parsing, and policy-ratchet evaluation with zero filesystem, network, or process I/O.

## Modules

- `bidi-unicode.ts` & `bidi-unicode-tables.ts`: 1:1 parity with `standards/components/bidi-unicode/check-bidi-unicode.mjs` covering all 10 hidden/BiDi codepoint rules (`U+0000`, `U+061C`, `U+200B..200F`, `U+202A..202E`, `U+2060..2064`, `U+2066..2069`, `U+FE00..FE0F`, `U+FEFF`, `U+E0000..E007F`, `U+E0100..E01EF`), `BINARY_EXTENSIONS`, `TEXT_EXTENSIONS`, `TEXT_BASENAMES`, UTF-16 LE/BE decoding, binary skip logic, and fatal UTF-8 validation.
- `cant-fail-scanner.ts`, `cant-fail-patterns.ts`, `cant-fail-python.ts`, `cant-fail-csharp.ts`, `cant-fail-csharp-mask.ts`, `cant-fail-csharp-scope.ts`, `cant-fail-configs.ts`: Cross-language test audit across JS/TS, Python, C#, Go, Bash, PowerShell, and runner configs (`zero-assertion`, `recomputed-expectation`, `conditional-assertion`, `inert-assertion`, `mock-only-oracle`, `flaky-passes-suite`, `only-not-forbidden`).
- `quality-ratchets.ts`: Inline `github-script` line limits, deep parent traversal checks (`3+` levels), and diff-scoped surviving-mutant advisory reporting (`evaluateDiffMutationReport`) with no percentage threshold gate.
- `ratchet-scanners.ts`, `policy-ratchets.ts`, `policy-ratchet-settings.ts` & `ratchets.ts`: Monotonic policy-ratchet facade (`evaluatePolicyRatchets`, `resolvePolicyRatchetSettings`) across `AGENTS.md` / spoke / prompt context budgets, inline `run:` lines, parameter ceilings, deep traversals, BiDi/UTF-8, and can't-fail tests.
- `static-analysis-parsers.ts` & `static-analysis.ts`: Normalized JSON/text parsers and shrinking-ratchet evaluation for `osv-scanner`, `biome`, `ruff`, `knip`, `vulture`, `ast-grep`, and `golangci`.
- `checks-summary.ts`: Parallel check step aggregation for `run-checks` (`DEFAULT_PARALLEL_CHECK_IDS`, `evaluateChecksOutcome`).

## Contracts

- Imports shared modules strictly through `#shared/kernel/index.ts`, `#shared/configuration/index.ts`, `#shared/presentation/index.ts`, and `#shared/runtime/index.ts`.
- Never imports peer capability slices (`diff-partitioning`, `pull-request-review`).
