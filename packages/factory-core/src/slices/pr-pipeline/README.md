# PR Pipeline Slice

Pure pull-request evaluation, soundness invariants, deterministic risk scoring, adaptive 3-tier diff sharding, fail-closed verdict reduction, bot thread triage, and co-located review/verify prompts for `factory-pr-pipeline.yml`.

- `pr-readiness.mjs`: Proof-carrying `ReadyPr` / `BlockedPr` / `WaitingPr` evaluation and tier-major stack frontier (`conflicts -> threads -> ci -> merge-gate`).
- `soundness-guards.mjs`: Self-checking invariants preventing false `READY` verdicts or `pass` reports hiding errors.
- `stage-pipeline.mjs`: Direct ordered middleware pipeline (`runPipeline`) with soundness enforcement.
- `merge-risk.mjs`: Deterministic `merge-risk` scorer (`0..100`) and fail-closed `spec-verify` path-skip evaluator.
- `diff-parser.mjs` & `hunk-splitter.mjs`: Pure git `--raw`/`--numstat`/unified diff parsers and line-bounded (`--cut-lines`-style) hunk splitter.
- `diff-classify.mjs` & `diff-partition.mjs`: Risk-tier classifier, rename/copy/generated deduplicator, and 3-tier (`full` / `sharded` / `risk-prioritized`) map-reduce partitioner (`<=12` shards, `<=150 KB`, `<=25` files/shard).
- `verdict-reducer.mjs`: Fail-closed per-shard JSON verdict validator (`head_sha`, `coverage_mode`, `files_reviewed`) and multi-leg aggregator.
- `bugbot-triage.mjs`: 3-way rubric (`auto-resolve`, `fix-required`, `escalate-human`) protecting `security`, `privacy`, `auth`, `migration`, and `concurrency`.
- `auto-merge.mjs` & `auto-merge-graphql.mjs`: Pure fail-closed eligibility evaluator and SHA-bound GraphQL mutation builders (`enablePullRequestAutoMerge`, `enqueuePullRequest`, `mergePullRequest`, `disablePullRequestAutoMerge`) for `stages.merge`.
- `dependabot-tier.mjs`: Policy-driven Dependabot tier classifier (`auto` vs `review`) against `standards` `dependabot-policy/policy.json` and optional `.factory.json` overrides.
- `unblock.mjs`: Pure bounded event-driven eligibility evaluator (`evaluateUnblockEligibility`), round-marker parser (`<!-- factory-unblock-round: N head=<sha> -->`), and `<3 KB` remediation prompt builder (`buildUnblockPrompt`) for `stages.unblock`.
- Co-located `code-review.*`, `security-review.*`, `spec-verify.*`, and `unblock-fix.*`.
