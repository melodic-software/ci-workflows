# Keep write tokens and pull request settings away from agents

Agents reviewing or fixing pull requests read author-controlled checkouts and may run their code. Every agent job therefore holds read-only access ([`_execute-agent.yml`](../../.github/workflows/_execute-agent.yml)); a non-model job validates output and publishes with a short-lived token. Claude and Codex start isolated from checkout settings, hooks, and plugins so PRs cannot run beside credentials or alter reviews.

## Considered options

- **Agent write token.** Earlier design; models could push to unprotected branches.
- **Load checkout harness settings.** PRs could inject hooks or plugins beside model credentials.
- **Read policy from target branch.** Unprotected targets could alter it; threat models and org policy load from default branch.
- **Anthropic's `claude-security` Action.** Steerable by PR text, runs untrusted code, risks public disclosure, requires metered billing.

## Consequences

- Shell stages run head code; the absent write token is the binding boundary.
- Accepted risks: `pull_request` base-branch settings may come from an unprotected branch; sandboxing enables unprivileged user namespaces; `pull_request` runs this repo's workflows from head; a steered agent could push a workflow running with org secrets before review (remedy: move secrets, not limit agents); stale-base sync via GitHub's merges endpoint bypasses `publish-verified-commit` for base-side changes.
- Default-branch review overrides (`docs/review/<stage>.md`) are trusted and can contradict fixed rules (only as safe as default-branch protection); Codex ignores them, and renames/removals need caller coordination.

## Confirmation

- [`_execute-agent.yml`](../../.github/workflows/_execute-agent.yml)
- [`isolated-home.test.ts`](../../packages/automation-core/src/shared/agent-execution/harnesses/isolated-home.test.ts)
- [`repo-invariants.test.cjs`](../../.github/scripts/repo-invariants.test.cjs)
