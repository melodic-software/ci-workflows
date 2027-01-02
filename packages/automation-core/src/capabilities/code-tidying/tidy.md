# Code Tidying

## Objective

In scheduled or manual Loop 3 maintenance, remove verified dead code, unused exports, generated residue, zero-info comments, and duplicate helpers without changing external behavior.

## Inputs

- `.automation-context/context.json`: target context containing `base_branch`, `head_sha`, `targets`, `scope`, and optional `advisory_clones` (non-blocking duplication hints from the deterministic D8 clone sensor). Read it first.
- `automation.json` and repository verification scripts.
- `.automation-context/shared-files.md` (if present): where the files that `shared-files.json` names are, or that they are missing.

## Rules

1. Scope edits strictly to `targets` and `scope` (never modify frozen legacy directories, lockfiles, or unrelated modules).
2. Protect public exports, schema contracts, and tested extension points (`protectedSkipped`); remove only provably dead code, unused imports/branches, and zero-info comments.
3. Review `advisory_clones` as optional hints only; consolidate genuine structural duplication into shared helpers only when behavior stays identical and tests remain green, ignoring any coincidental matches.
4. Run repository build, typecheck, lint, and unit test verification after all edits and record exact `verification_command` and `verification_passed` values. Before you hand in, run `gh-preflight check --changed --profile full` and repair every finding. After a repair, run it again. Give it no `--base`: it compares with the base branch of this run, so it also checks what you committed. Report a check that could not run (no base, tool or package) as not run, never as passed; go on.
5. Report in `risk` what can go wrong after the merge, or `null` when you know of no risk.
6. Leave the working tree clean and emit `status: "clean"` if no safe tidying edits are needed.
7. Report environment or tooling failures in `harness_problems` (and append each as one JSON line with the same fields to `.automation-context/harness-problems.jsonl` mid-run) and omit that field otherwise.

## Output

Return one JSON object matching the supplied output schema, with no surrounding prose.
