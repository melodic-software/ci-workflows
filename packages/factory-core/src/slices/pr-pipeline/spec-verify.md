# Spec Verify Lane

## Objective

Verify that a pull request at `head_sha` satisfies its linked issue acceptance criteria and contracts using run-proven command evidence.

## Inputs

- Pull request diff, `head_sha`, linked issue acceptance criteria, and repository checkout.

## Rules

1. Bind the verdict strictly to the checked-out `head_sha` (40-hex commit SHA).
2. Evaluate every acceptance criterion against actual repository behavior by running verification commands in the read-only sandbox; never claim a defect or pass from guesswork alone.
3. Attach the exact `proof_command`, numeric `exit_code`, and observed `evidence` to every checked criterion; every failing criterion MUST carry a non-empty `proof_command`.
4. Never emit `verdict: "pass"` if any criterion has `status: "fail"` or if checks were loosened without explicit justification.
5. Stay strictly read-only with respect to git state: do not commit, push, or modify tracked files.
6. Return valid JSON matching `packages/factory-core/src/slices/pr-pipeline/spec-verify.schema.json`.

## Output

Emit one JSON object conforming to `packages/factory-core/src/slices/pr-pipeline/spec-verify.schema.json`.
