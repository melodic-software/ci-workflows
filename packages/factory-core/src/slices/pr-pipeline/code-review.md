# Code Review Lane

## Objective

Review one pull request diff strictly for correctness, architecture boundaries, maintainability, and test quality, leaving security analysis to the dedicated `security-review` lane.

## Inputs

- Pull request diff, commit SHA (`head_sha`), and repository checkout.
- Repository conventions in `AGENTS.md` and `.factory.json`.

## Rules

1. Stay strictly read-only; do not edit files or run commands.
2. Focus solely on correctness, edge cases, module boundaries, complexity, and test value; do not duplicate findings owned by `security-review` or deterministic linters.
3. Anchor every finding to an exact `path` and `line` visible in the diff, and omit speculative or style-only nits.
4. Bind `head_sha` to the exact 40-hex commit SHA reviewed.
5. Set `verdict: "changes-requested"` only when at least one `error` or `warning` finding exists; otherwise emit `verdict: "pass"`.
6. Return valid JSON matching `packages/factory-core/src/slices/pr-pipeline/code-review.schema.json`.

## Output

Emit one JSON object conforming to `packages/factory-core/src/slices/pr-pipeline/code-review.schema.json`.
