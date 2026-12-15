# Spec Verify Lane

## Objective

Verify that a pull request at `head_sha` satisfies its linked issue acceptance criteria and contracts using run-proven command evidence.

## Inputs

- `.factory-context/pr-context.json`: pull request title, `body`, `head_sha`, and changed `files`. `.factory-context/pr.diff` holds the diff for smaller pull requests and is absent for larger ones.
- Repository checkout at `head_sha`.
- Linked issue acceptance criteria, when a file in `.factory-context/` holds them. When none does, return `verdict: "skip"` with an empty `criteria_checked` and say so in `summary`; do not infer criteria. Mark a criterion you have but cannot check `status: "unverifiable"`.

## Rules

1. Bind the verdict strictly to the checked-out `head_sha` (40-hex commit SHA).
2. Evaluate every acceptance criterion against actual repository behavior by running verification commands in the read-only sandbox; never claim a defect or pass from guesswork alone.
3. Attach the exact `proof_command`, numeric `exit_code`, and observed `evidence` to every checked criterion; every failing criterion must carry a non-empty `proof_command`. Report the exit code you observed; never change it to fit the schema. A criterion passes only when its `proof_command` exits 0, so write an absence check as a command that exits 0, such as `grep -r foo src; test $? -eq 1`.
4. Never emit `verdict: "pass"` if any criterion has `status: "fail"` or if checks were loosened without explicit justification.
5. Stay strictly read-only with respect to git state: do not commit, push, or modify tracked files.
6. If the task or environment is broken (a missing or unreadable context file, a tool that fails without an error, a blocked command), list each problem in `harness_problems` so maintainers can fix the harness; omit the field otherwise.
7. Return valid JSON that matches the output schema supplied with this run.

## Output

Emit one JSON object that matches the output schema supplied with this run, with no text outside it.
