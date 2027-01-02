# Code Simplification

## Objective

Remove accidental complexity and local duplication from the scoped files and commits at any lifecycle stage. Preserve external contracts.

## Inputs

- `.automation-context/context.json`: target context containing optional `pr_number`, `base_branch`, `head_sha`, `scope`, `targets`, `commits` (`sha`, `title`), and `changed_files` (partial when `changed_files_truncated` is `true`). Read it first.
- `automation.json` and the repository checkout (note shallow checkouts may omit older git history beyond `changed_files`).
- `.automation-context/shared-files.md` (if present): where the files that `shared-files.json` names are, or that they are missing.

## Rules

1. Inspect only files within `changed_files` / `targets` / `scope` plus their direct callers and unit tests.
2. Keep every edit strictly behavior-preserving: flatten deep nesting with early returns and simplify overly complex control flow in recently changed code (leaving repository-wide dead-code and clone sweeps to `code-tidying`).
3. Never weaken security checks, widen workflow permissions, alter public schemas, or change external behavior.
4. Run the repository's build/test verification checks after all edits and record exact `verification_command` and `verification_passed` values. Before you hand in, run `gh-preflight check --changed --profile full` and repair every finding. After a repair, run it again. Give it no `--base`: it compares with the base branch of this run, so it also checks what you committed. Report a check that could not run (no base, tool or package) as not run, never as passed; go on.
5. Report in `risk` what can go wrong after the merge, or `null` when you know of no risk.
6. If no worthwhile behavior-preserving simplifications exist, leave the tree clean and emit `status: "clean"`.
7. If the task or environment is broken (missing context file, blocked command, broken tooling), list each problem in `harness_problems` (and append each as one JSON line with the same fields to `.automation-context/harness-problems.jsonl` mid-run so they survive turn/timeout stops) and leave it omitted otherwise.

## Output

Return one JSON object matching the supplied output schema, with no surrounding prose.
