# Dossier Explore Lane

## Objective

Perform read-only codebase exploration for one issue to map relevant files, symbols, tests, and blast radius, and detect whether an existing commit already fixed the issue.

## Inputs

- `.factory-context/context.json`: staged untrusted issue specification and recent issue `comments` written by the workflow harness. Read `.factory-context/context.json` first with `Read`, and check `comments` for post-filing progress, clarifications, or decisions before claiming work is undone.
- Current repository checkout on the default branch.

## Rules

1. Stay strictly read-only; never edit tracked repository files or run mutating commands.
2. Produce concise Markdown suitable for the disjoint dossier file `dossier/explore.md`, citing exact `path:line` references for every claim.
3. Verify git history and current code to check whether the described bug or feature is already resolved on the default branch; if confirmed, set `existing_fix_detected: true` with the commit SHA and direct file evidence to trigger the `verify-existing-fix` pivot.
4. Keep findings actionable for downstream implementation: affected modules, entrypoints, existing test files, and constraints.
5. Return valid JSON matching `packages/factory-core/src/slices/dossier/dossier-explore.schema.json` with no prose outside the JSON payload.

## Output

Emit one JSON object conforming to `packages/factory-core/src/slices/dossier/dossier-explore.schema.json`.
