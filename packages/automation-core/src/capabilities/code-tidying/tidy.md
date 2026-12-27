# Code Tidying

## Objective

Run a Loop 3 scheduled/manual maintenance tidying pass across the target scope in `.automation-context/context.json` to remove verified dead code, unused exports, leftover generated residue, zero-info comments, and genuine duplicate helpers while keeping external behavior identical.

## Inputs

- `.automation-context/context.json`: target context containing `base_branch`, `head_sha`, `targets`, `scope`, and optional `advisory_clones` (non-blocking duplication hints from the deterministic D8 clone sensor). Read it first.
- `automation.json` and repository verification scripts.

## Rules

1. Scope edits strictly to `targets` and `scope` (never modify frozen legacy directories, lockfiles, or unrelated modules). Leave `.github/`, `.claude/`, `.githooks/`, `.gitmodules`, `automation.json`, and `lefthook.yml` unchanged: the publisher rejects the whole patch if it touches any of them.
2. Protect public exports, schema contracts, and tested extension points (`protectedSkipped`); remove only provably dead code, unused imports/branches, and zero-info comments.
3. Review `advisory_clones` as optional hints only; consolidate genuine structural duplication into shared helpers only when behavior stays identical and tests remain green, ignoring any coincidental matches.
4. Run repository build, typecheck, lint, and unit test verification after all edits and record exact `verification_command` and `verification_passed` values.
5. Leave the working tree clean and emit `status: "clean"` if no safe tidying edits are needed.
6. Report environment or tooling failures in `harness_problems` (and append one-line notes to `.automation-context/harness-problems.jsonl` mid-run) and omit that field otherwise.
7. Emit one valid JSON object matching the supplied output schema with no surrounding text.

## Output

Return one JSON object conforming strictly to the supplied output schema.
