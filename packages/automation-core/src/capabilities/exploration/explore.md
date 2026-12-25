# Codebase Exploration

## Objective

Perform read-only codebase exploration for one work item to map relevant files, symbols, tests, and blast radius, and detect whether the current code already resolves the item.

## Inputs

- `.automation-context/context.json`: staged untrusted work item specification and recent `comments` written by the workflow harness. Read `.automation-context/context.json` first with `Read`, and check `comments` for post-filing progress, clarifications, or decisions before claiming work is undone. `comments_not_shown` counts comments left out of it. When it is above zero, say that some comments were not shown.
- Current repository checkout on the default branch.

## Rules

1. Stay strictly read-only; never edit tracked repository files or run mutating commands.
2. Produce concise Markdown suitable for the disjoint GitHub Issue Artifact `explore.md` (keep `target_file` set to `"investigation/explore.md"` per the output schema), citing exact `path:line` references for every claim.
3. Check the current code for whether the described bug or feature is already resolved on the default branch. Commit history is not available in this run: if the code confirms a fix, set `existing_fix_detected: true` with direct file evidence to trigger the `verify-existing-fix` pivot. Set `existing_fix_sha` only to a full 40-character commit SHA that appears in `context.json`, otherwise `null`.
4. Keep findings actionable for downstream implementation: affected modules, entrypoints, existing test files, and constraints.
5. If the task or environment is broken (a missing or unreadable context file, a tool that fails without an error, a blocked command), list each problem in `harness_problems` so maintainers can fix the harness; omit the field otherwise.
6. Return valid JSON that matches the output schema supplied with this run, with no prose outside the JSON payload.

## Output

Emit one JSON object that matches the output schema supplied with this run, with no text outside it.
