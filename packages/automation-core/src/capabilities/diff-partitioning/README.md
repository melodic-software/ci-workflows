# `diff-partitioning` Capability

Pure-TypeScript PR diff parser, risk classifier, `--cut-lines` hunk splitter, and 3-tier partition packer (`full` / `partitioned` / `risk-prioritized`) with zero Node I/O.

## Modules

- `diff-parser.ts`: Parses NUL-delimited `git diff --raw -z` (`parseGitDiffRaw`), `git diff --numstat -z` (`parseGitDiffNumstat`), and splits unified diffs (`splitUnifiedDiffByFile`).
- `diff-classify.ts`: Classifies risk tiers (`A` | `B` | `C`) and review categories (`classifyDiffFile`), combines raw+numstat entries (`combineDiffNumstat`), and picks files for patch fetching (`selectPathsForPatchFetch`).
- `skipPaths` of `stages.diff-partitioning` in `automation.json` on the base branch leaves files out of every partition, except files of risk tier `A`. `diff-unseen.ts` reports each one, and marks it `skipped` when it is a plain file, so that the central merge job accepts it.
- A file that is only renamed or copied into `docs/review/` is reviewable, because its text becomes review policy.
- `hunk-splitter.ts`: Splits oversized patches and hunks at line boundaries (`splitPatchIntoLineBoundedChunks`) so no partition chunk exceeds byte ceilings.
- `diff-summary.ts` & `diff-partition.ts`: Packs pieces into <=12 bounded partitions (`<=150 KB`, `<=25` files per partition) emitting `partition_id`, `partition-XX.diff`, and `readonly` partition manifests (`partitionPrDiff`).
- `diff-unseen.ts`: Lists the changed files that no partition shows in full, and why (`unseenFiles` of `partitionPrDiff`).

## Contracts

- Imports only from `#shared/kernel/index.ts` and `#shared/runtime/index.ts`.
