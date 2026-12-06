# PR Pipeline Slice

Focused orchestrator and fail-closed verdict-reducer slice for `factory-pr-pipeline.yml`: PR readiness, soundness invariants, deterministic merge-risk scoring, stage DAG planning, multi-shard verdict reduction with Codex fallback, and co-located review/verify prompts.

- `pr-readiness.ts`: Proof-carrying `ReadyPr` / `BlockedPr` / `WaitingPr` evaluation and tier-major stack frontier (`conflicts -> threads -> ci -> merge-gate`).
- `soundness-guards.ts`: Self-checking invariants preventing false `READY` verdicts or `pass` reports hiding errors.
- `stage-dag.ts` & `stage-pipeline.ts`: Configurable stage wave planner (`planStageExecution`) and ordered middleware pipeline (`runPipeline`) with soundness enforcement.
- `merge-risk.ts`: Deterministic `merge-risk` scorer (`0..100`), docs-only `security-review` skip evaluator, and fail-closed `spec-verify` path-skip evaluator.
- `verdict-reducer.ts`, `verdict-types.ts`, `codex-fallback.ts`, `codex-fallback-wait.ts`, & `codex-comment-parser.ts`: Fail-closed per-shard JSON verdict validator (`head_sha`, `coverage_mode`, `files_reviewed`), multi-leg aggregator, pure Codex fallback wait/request state machine, and fail-closed Codex App fallback evaluator.
- Co-located `code-review.*`, `security-review.*`, and `spec-verify.*`.

Peer slices extracted from `pr-pipeline`: `auto-merge/`, `dependabot-tier/`, `diff-partition/`, `external-reviewers/`, and `unblock/`.
