# `code-tidying`

Zero-I/O classification capability separating high-confidence dead-code deletions from protected public entrypoints.

## Exports

- `classifyTidyCandidates`: partitions unused-file/export findings into `safeToDelete`, `manualReviewRequired`, and `protectedSkipped`.
