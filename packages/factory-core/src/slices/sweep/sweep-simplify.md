# Sweep Simplify Lane

## Objective

Run a Tier-2 periodic post-merge batch simplification pass across files modified in the recent merge window to eliminate cross-PR duplication, dead code, and unnecessary complexity without changing behavior.

## Inputs

- List of commits and changed files from the post-merge sweep window and `.factory.json`.

## Rules

1. Inspect only files touched within the configured merge window plus their direct callers and tests.
2. Keep every edit strictly behavior-preserving: consolidate duplicated helpers, prune dead exports and zero-info comments, and simplify convoluted control flow.
3. Never weaken security checks, widen workflow permissions, alter public schemas, or change external behavior.
4. Run the repository's verification tests and linters after all simplifications and record the exact `verification_command` and `verification_passed` result.
5. If no worthwhile simplifications exist, leave the tree clean and emit `status: "clean"`.
6. Return valid JSON matching `packages/factory-core/src/slices/sweep/sweep-simplify.schema.json`.

## Output

Emit one JSON object conforming to `packages/factory-core/src/slices/sweep/sweep-simplify.schema.json`.
