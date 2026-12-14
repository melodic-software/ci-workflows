# `pull-request-review` Capability

Pure-TypeScript pull request risk scoring, skip policies, overlap detection, partition verdict reduction, Codex App fallback, readiness proofs, and soundness guards with zero I/O.

## Modules

- `merge-risk.ts`: Deterministic `scoreMergeRisk`, D3 `shouldSkipSpecVerify` (short-circuiting missing linked-issue criteria before `NEVER_SKIP_SPEC_PATTERNS`), and fail-closed `shouldSkipSecurityReview`.
- `overlap-detector.ts`: D6 `detectOpenPrOverlap` emitting advisory warnings on standard file intersections and escalating only when overlapping files touch restricted/contract paths.
- `verdict-reducer.ts`, `verdict-types.ts`, `degradation.ts`, `codex-*.ts`: Fail-closed per-partition review validation (`partition`, `partitionId`), Draft 2020-12 `spec-verify` reduction, Codex fallback state extraction/wait machine, and same-repo `automation-off-deterministic` degradation.
- `soundness-guards.ts`, `pr-readiness.ts`, `stage-dag.ts`, `stage-pipeline.ts`: `assertSoundPrVerdict`, `assertSoundStageReport`, `assertSoundSpecVerifyArtifact`, PR readiness proof builder, and stage DAG/pipeline runner.

## Contracts

- Imports strictly through `#shared/kernel/index.ts` and `#shared/presentation/index.ts`.
- Never imports peer capability slices (`repository-checks`, `diff-partitioning`).
