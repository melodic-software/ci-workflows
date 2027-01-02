# Fix the environment problem with `AGENTS.md`

## Goal

No agent run has the problem with `AGENTS.md` any more, so that it no longer stops or slows their work.

## Context

Agents reported a problem with `AGENTS.md` in their task or environment.

- Stage: `code-review`
- Category: `context-missing`
- In the words of the agent: `AGENTS.md is absent from the checkout.`

Runs that reported it within 7 days:

- https://github.com/o/r/actions/runs/101
- https://github.com/o/r/actions/runs/102

Opened by run: https://github.com/o/r/actions/runs/102

A workflow opened this issue without a model, because 2 runs named the same subject. Later reports only update the list of runs. Close it once the cause is fixed: a new issue then needs 2 new runs.

<!-- report-failure-issue: harness-problem-<fingerprint> -->
