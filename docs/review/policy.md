# Review policy

Repository-specific review policy for `melodic-software/ci-workflows` (public reusable GitHub Actions workflows, composite actions, `packages/automation-core` engine, and `evals/pr-review/` outcome evals shared across `melodic-software`). Inherits the organization four-axis baseline and owner stop contract in [`standards/review/policy-defaults.md`](https://github.com/melodic-software/standards/blob/main/standards/review/policy-defaults.md).

## Risk

- **Supply-chain and execution-plane security:** Changes to `.github/workflows/`, `.github/actions/`, `.github/scripts/`, trusted-trigger guards, OIDC token-broker adapters, `actions.lock`, SHA-pinning rules, or `@stable` channel promotion directly control code execution across every consuming repository. Treat script injection, untrusted PR-head policy loading, loosened actor checks, or unpinned third-party actions as full-severity findings.
- **Fail-closed policy & billing invariants:** Policy cascade resolution must read strictly from the default branch (never the pull request's head or another base branch) and keep `policySelfEdit` fail-closed. Preserve model-routing capability-tier blocks and metered-API cost guardrails.
- **Public-repository boundary:** Never expose private infrastructure details, tokens, or credentials in fixtures, eval cases, or telemetry outputs.

## Architecture

- **Pure-vs-I/O vertical slices:** Every capability under `packages/automation-core/src/capabilities/**` must remain pure TypeScript with zero Node.js builtins and zero `fetch()` calls; keep I/O strictly in thin `.github/actions/` and `.github/scripts/` adapters.
- **Harness and vendor neutrality:** Keep core policy, prompt, and reducer logic harness-agnostic behind thin adapter seams (`claude-code`, `codex-cli`, `gemini-cli`).
- **Contract and eval compatibility:** Preserve backward compatibility for `schemas/v1/*.schema.json` and reusable workflow inputs/outputs, keep `npm run verify` green, and ensure prompt or classifier changes pass `evals/pr-review/` checks.

## Decisions

- Escalate breaking changes to `schemas/v1/` contracts, reusable workflow interfaces, default stage enablement, semantic classifier enforcement flips (`advisory` to `enforcing`), or `@canary` to `@stable` promotion gates.
- Routine bug fixes, pure-slice unit tests, eval fixture additions, and backward-compatible workflow refinements proceed autonomously.

## Break-glass

- Red-`main` recovery reverts and urgent security or fleet-blocking workflow hotfixes labeled `break-glass` may bypass non-security ceremony once `npm run verify` and trusted-trigger tests pass.
- Break-glass never relaxes SHA-pinning, trusted-trigger verification, default-branch policy loading, or `docs/review/policy.md` self-edit review.
