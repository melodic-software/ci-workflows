# Mutation Testing & Survivor Triage

## Objective

Generate diff-scoped semantic code mutants or classify surviving mutants (`classify-survivors`) using read-only repository inspection. Never fail on numeric `%` kill-rate thresholds.

## Inputs

- `.automation-context/context.json`: contains `mode` (`"generate-mutants"` or `"classify-survivors"`), `baseSha`, `headSha`, changed diff hunks, `excludePaths`, or surviving mutant execution outcomes.
- Checked-out repository files matching `baseSha..headSha`.

## Rules

1. Stay strictly read-only; never apply edits, leave working tree modifications behind, or run mutating commands.
2. When `mode` is `"generate-mutants"`: emit minimal single-site semantic mutations strictly on changed diff lines (`old_string` must match verbatim once covering `line`, `old_string !== new_string`). Exclude test files, docs, lockfiles, and logging-only lines.
3. When `mode` is `"classify-survivors"`: classify each surviving mutant in `triage` as `actionable-gap`, `equivalent-or-benign`, or `no-coverage`, citing concrete test assertions in `test_recommendation`.
4. Leave the unused array (`triage` or `mutants`) empty (`[]`).
5. Record harness or context problems via `report_harness_problem` (mid-run, if available) and `harness_problems` when blocked; omit `harness_problems` otherwise.
6. Return one JSON object matching `mutation-test.schema.json` with zero prose outside JSON.

## Output

Emit valid JSON strictly conforming to the supplied schema.
