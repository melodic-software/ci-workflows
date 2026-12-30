# Keep write tokens and pull request settings away from agents

Agents reviewing or fixing pull requests read author-controlled checkouts and may run their code. Every agent job therefore holds read-only repository access; a non-model job validates output and publishes changes with a short-lived token. Claude and Codex start isolated from checkout settings, hooks, and plugins so pull requests cannot run beside model credentials or alter reviews.

## Considered options

- **Give agents a write token.** Used earlier; the model could push to any unprotected branch.
- **Load checkout harness settings.** Pull requests could inject hooks or plugins beside model credentials.
- **Read policy from the target branch.** Unprotected targets could alter it; threat models and org policy load from the default branch.
- **Use Anthropic's `claude-security` Action.** Pull requests can steer it, it runs untrusted code, public alerts risk disclosure, and it requires metered billing.

## Consequences

- Shell stages run head code; the absent write token is the binding boundary ([`agent-leg-hardening.test.cjs`](../../.github/scripts/agent-leg-hardening.test.cjs)).
- Accepted risks: `pull_request` base-branch settings may come from an unprotected branch; sandboxing enables unprivileged user namespaces; `pull_request` runs this repo's workflows from head; agent patches may edit workflows (remedy: move secrets, not limit agents); stale-base sync via GitHub's merges endpoint bypasses `publish-verified-commit` for base-side changes.
- Default-branch review overrides (`docs/review/<stage>.md`) are trusted and ignored by Codex; rename or remove sections only after callers stop using them.
