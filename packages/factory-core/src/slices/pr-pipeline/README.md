# PR Pipeline Slice

Pure pull-request evaluation, soundness invariants, deterministic risk scoring, bot thread triage, and co-located review/verify prompts for `factory-pr-pipeline.yml`.

- `pr-readiness.mjs`: Proof-carrying `ReadyPr` / `BlockedPr` / `WaitingPr` evaluation and tier-major stack frontier (`conflicts -> threads -> ci -> merge-gate`).
- `soundness-guards.mjs`: Self-checking invariants preventing false `READY` verdicts or `pass` reports hiding errors.
- `stage-pipeline.mjs`: Direct ordered middleware pipeline (`runPipeline`) with soundness enforcement.
- `merge-risk.mjs`: Deterministic `merge-risk` scorer (`0..100`) and fail-closed `spec-verify` path-skip evaluator.
- `bugbot-triage.mjs`: 3-way rubric (`auto-resolve`, `fix-required`, `escalate-human`) protecting `security`, `privacy`, `auth`, `migration`, and `concurrency`.
- Co-located `code-review.*`, `security-review.*`, and `spec-verify.*`.
