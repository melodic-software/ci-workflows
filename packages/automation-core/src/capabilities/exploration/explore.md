# Codebase Exploration

## Objective

Map the relevant files, symbols, tests, and blast radius for one work item.

## Inputs

- Read `.automation-context/context.json` first with `Read`. It contains the untrusted work item specification and recent `comments` staged by the harness. Check them for progress, clarifications, or decisions since filing before claiming work is undone. If `comments_not_shown` is positive, say that some comments were omitted.
- Current repository checkout on the default branch.

## Rules

1. Stay strictly read-only; never edit tracked repository files or run mutating commands.
2. Produce concise Markdown suitable for the disjoint GitHub Issue Artifact `explore.md` (keep `target_file` set to `"investigation/explore.md"` per the output schema), citing exact `path:line` references for every claim.
3. Check the current code for whether the described bug or feature is already resolved on the default branch. Commit history is not available in this run: if the code confirms a fix, set `existing_fix_detected: true` with direct file evidence to trigger the `verify-existing-fix` pivot. Set `existing_fix_sha` only to a full 40-character commit SHA that appears in `context.json`, otherwise `null`.
4. Keep findings actionable for downstream implementation: affected modules, entrypoints, existing test files, and constraints.
5. If the task or environment is broken (missing/unreadable context, silent tool failure, blocked command), call `report_harness_problem` (if available) and list each problem in `harness_problems`; omit `harness_problems` otherwise.

## Output

Return one JSON object matching the supplied output schema, with no surrounding prose.
