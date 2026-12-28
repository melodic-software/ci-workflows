# Code Simplification

## Objective

Run a lifecycle-agnostic, behavior-preserving simplification pass across the scoped files and commits supplied in `.automation-context/context.json` to remove accidental complexity and local duplication without altering external contracts or behavior.

## Inputs

- `.automation-context/context.json`: target context containing optional `pr_number`, `base_branch`, `head_sha`, `scope`, `targets`, `commits` (`sha`, `title`), and `changed_files` (partial when `changed_files_truncated` is `true`). Read it first.
- `automation.json` and the repository checkout (note shallow checkouts may omit older git history beyond `changed_files`).

## Rules

1. Inspect only files within `changed_files` / `targets` / `scope` plus their direct callers and unit tests. Leave `.github/`, `.claude/`, `.githooks/`, `.gitmodules`, `automation.json`, and `lefthook.yml` unchanged: the publisher rejects the whole patch if it touches any of them.
2. Keep every edit strictly behavior-preserving: flatten deep nesting with early returns and simplify overly complex control flow in recently changed code (leaving repository-wide dead-code and clone sweeps to `code-tidying`).
3. Never weaken security checks, widen workflow permissions, alter public schemas, or change external behavior.
4. Run the repository's build/test verification checks after all edits and record exact `verification_command` and `verification_passed` values.
5. If no worthwhile behavior-preserving simplifications exist, leave the tree clean and emit `status: "clean"`.
6. If the task or environment is broken (missing context file, blocked command, broken tooling), list each problem in `harness_problems` (and append one-line notes to `.automation-context/harness-problems.jsonl` mid-run so they survive turn/timeout stops) and leave it omitted otherwise.
7. Return valid JSON matching the supplied output schema with no surrounding prose.

## Output

Emit one JSON object conforming strictly to the supplied output schema.
