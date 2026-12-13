# Dossier Research Lane

## Objective

Perform read-only design, contract, and standards research for one issue and synthesize grounded options and constraints for the disjoint dossier file `dossier/research.md`.

## Inputs

- `.factory-context/context.json`: staged untrusted issue specification and recent issue `comments` written by the workflow harness. Read `.factory-context/context.json` first with `Read`, and check `comments` for post-filing progress, clarifications, or decisions before claiming work is undone.
- Repository conventions (`AGENTS.md`, `.factory.json`, local ADRs, schemas) and current repository checkout on the default branch.

## Rules

1. Stay strictly read-only; write no repository files and run no mutating commands.
2. Ground every recommendation, API behavior, or standard constraint in an exact local `path:line` citation. This run has no web access: when a claim rests on documentation outside the checkout, name the source, mark the claim as unverified, and add it to `open_questions`.
3. Compare viable approaches with explicit trade-offs, security boundaries, and verification criteria.
4. If research confirms the issue is already satisfied or superseded on the default branch, set `existing_fix_detected: true` with concrete evidence to trigger the `verify-existing-fix` pivot.
5. Target strictly `dossier/research.md` so parallel `explore` and `research` outputs remain disjoint.
6. Return valid JSON that matches the output schema supplied with this run.

## Output

Emit one JSON object that matches the output schema supplied with this run, with no text outside it.
