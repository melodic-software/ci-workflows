# Code Simplification

## Objective

Run a Tier-2 periodic post-merge batch simplification pass across files modified in the recent merge window to eliminate cross-PR duplication, dead code, and unnecessary complexity without changing behavior.

## Inputs

- `.automation-context/context.json`: the post-merge simplification window. `commits` lists each merged commit (`sha`, `title`) and `changed_files` lists every path those commits touched (partial when `changed_files_truncated` is `true`). Read it first.
- `automation.json` and the repository checkout. The checkout is shallow, so the window's commits are not available to `git show` or `git log`.

## Rules

1. Inspect only files touched within the configured merge window plus their direct callers and tests.
2. Keep every edit strictly behavior-preserving: consolidate duplicated helpers, prune dead exports and zero-info comments, and simplify convoluted control flow.
3. Never weaken security checks, widen workflow permissions, alter public schemas, or change external behavior.
4. Run the repository's verification tests and linters after all simplifications and record the exact `verification_command` and `verification_passed` result.
5. If no worthwhile simplifications exist, leave the tree clean and emit `status: "clean"`.
6. If the task or environment is broken (a missing or unreadable context file, a tool that fails without an error, a blocked command), list each problem in `harness_problems` so maintainers can fix the harness; omit the field otherwise.
7. Return valid JSON that matches the output schema supplied with this run.

## Output

Emit one JSON object that matches the output schema supplied with this run, with no text outside it.
