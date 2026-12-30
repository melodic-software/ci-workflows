# Review policy

Repository-specific review policy for `melodic-software/ci-workflows` (public reusable GitHub Actions workflows, composite actions, `packages/automation-core` engine, and `evals/pr-review/` outcome evals shared across `melodic-software`). Inherits the organization four-axis baseline and owner stop contract in [`standards/review/policy-defaults.md`](https://github.com/melodic-software/standards/blob/main/standards/review/policy-defaults.md).

## Risk

- **Supply-chain and execution-plane security:** Changes to `.github/workflows/`, `.github/actions/`, `.github/scripts/`, trusted-trigger guards, OIDC token-broker adapters, `actions.lock`, or SHA-pinning rules directly control code execution across every consuming repository. Treat script injection, untrusted PR-head policy loading, loosened actor checks, or unpinned third-party actions as full-severity findings.
- **Fail-closed policy & billing invariants:** Policy cascade resolution must read strictly from the default branch (never the pull request's head or another base branch) and hold a change that makes a review rule or a merge rule looser, also when its meaning is in doubt or the merge-risk check gives no valid answer. Preserve metered-API cost guardrails.
- **Public-repository boundary:** Never expose private infrastructure details, tokens, or credentials in fixtures, eval cases, or telemetry outputs.

## Architecture

- **Pure-vs-I/O vertical slices:** Every capability under `packages/automation-core/src/capabilities/**` must remain pure TypeScript with zero Node.js builtins and zero `fetch()` calls; keep I/O strictly in thin `.github/actions/` and `.github/scripts/` adapters.
- **Harness seam:** Keep core policy, prompt, and reducer logic free of Claude Code details; the `claude-code` driver holds them.
- **Contract and eval compatibility:** Preserve backward compatibility for `schemas/v1/*.schema.json` and reusable workflow inputs/outputs, keep `npm run verify` green, and ensure prompt or classifier changes pass `evals/pr-review/` checks.

## Decisions

- Escalate breaking changes to `schemas/v1/` contracts, reusable workflow interfaces, default stage enablement, or semantic classifier enforcement flips (`advisory` to `enforcing`).
- Routine bug fixes, pure-slice unit tests, eval fixture additions, and backward-compatible workflow refinements proceed autonomously.

## Break-glass

- Inherits [`policy-defaults.md`](https://github.com/melodic-software/standards/blob/main/standards/review/policy-defaults.md) for red-`main` reverts and urgent security or fleet-blocking workflow hotfixes labeled `break-glass` once `npm run verify` and trusted-trigger tests pass; never relaxes SHA-pinning, trusted-trigger verification, default-branch policy loading, or `docs/review/policy.md` self-edit review.
