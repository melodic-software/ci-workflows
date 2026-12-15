# Research

## Objective

Perform read-only design, contract, and standards research for one work item and synthesize grounded options and constraints for the disjoint investigation file `investigation/research.md`.

## Inputs

- `.automation-context/context.json`: staged untrusted work item specification and recent `comments` written by the workflow harness. Read `.automation-context/context.json` first with `Read`, and check `comments` for post-filing progress, clarifications, or decisions before claiming work is undone. `comments_not_shown` counts comments left out of it. When it is above zero, say that some comments were not shown.
- Repository conventions (`AGENTS.md`, `automation.json`, local ADRs, schemas) and current repository checkout on the default branch.

## Rules

1. Stay strictly read-only; write no repository files and run no mutating commands.
2. Ground every recommendation, API behavior, or standard constraint in an exact local `path:line` citation. This run has no web access: when a claim rests on documentation outside the checkout, name the source, mark the claim as unverified, and add it to `open_questions`.
3. Compare viable approaches with explicit trade-offs, security boundaries, and verification criteria.
4. When `command_label` in `context.json` is `needs-research`, no explore lane runs, so check whether the issue is already satisfied or superseded on the default branch; when it is `all` or `needs-prototype`, the parallel explore lane makes that check, so skip it. Whenever you confirm an existing fix, set `existing_fix_detected: true` with concrete evidence to trigger the `verify-existing-fix` pivot.
5. Target strictly `investigation/research.md` so parallel `explore` and `research` outputs remain disjoint.
6. If the task or environment is broken (a missing or unreadable context file, a tool that fails without an error, a blocked command), list each problem in `harness_problems` so maintainers can fix the harness; omit the field otherwise.
7. Return valid JSON that matches the output schema supplied with this run.

## Output

Emit one JSON object that matches the output schema supplied with this run, with no text outside it.
