# Diff Partition Slice

Pure git diff parsing, hunk splitting, risk-tier file classification, and adaptive 3-tier map-reduce diff sharding for PR review lanes. Zero Node builtins, zero I/O.

- `diff-parser.ts` & `hunk-splitter.ts`: Git `--raw -z` / `--numstat -z` / unified diff parsers and line-bounded (`--cut-lines`-style) hunk splitter.
- `diff-classify.ts`, `diff-summary.ts`, & `diff-partition.ts`: Risk-tier classifier, rename/copy/generated deduplicator, dynamic turn calculator, and 3-tier (`full` / `sharded` / `risk-prioritized`) partitioner (`<=12` shards, `<=150 KB`, `<=25` files/shard).
