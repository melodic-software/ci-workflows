# Keep write tokens and pull request settings away from agents

An agent reviewing or fixing a pull request reads an author-controlled checkout and may execute its code. Every agent job therefore holds read-only repository access; a separate non-model job validates output and publishes changes with a short-lived token. Claude and Codex start isolated from checkout settings, hooks, and plugins so pull requests cannot run beside model credentials or alter their review.

## Considered options

- **Give agents a write token.** Used earlier; the model could push to any unprotected branch.
- **Load checkout harness settings.** Pull requests could inject hooks or plugins beside model credentials.
- **Read policy from the target branch.** An unprotected target could alter it; threat models and org policy load from the default branch.
- **Use Anthropic's `claude-security` Action.** Pull request text can steer it, it runs untrusted code, public alerts risk disclosure, and it requires metered billing.

## Consequences

- Shell-enabled stages run head code, making the absent write token the binding boundary.
- On `pull_request`, base-branch settings (stage policy, additive review criteria, standards opt-in, sync exemptions) may come from an unprotected branch.
- Accepted risks: sandboxing enables unprivileged user namespaces on hosted runners, and `pull_request` runs this repository's workflow files from the pull request branch.
- The owner accepted that an agent's patch may change every file, workflow files included, as a local agent may. A steered agent could push a workflow that runs with organization secrets before review. The remedy is moving the secrets, not limiting agents.
- Stale-base sync merges the base branch, or the merge group's base commit after a queue ejection, through GitHub's merges endpoint without passing `publish-verified-commit` guards. A workflow change already on the base side reaches the pull request branch unchecked; this is accepted because the change comes from the base side, not from the agent patch.
- Repository review prompt overrides (`docs/review/<stage>.md`) load only from the default branch. Their text is trusted and can contradict fixed rules, so it is only as safe as default-branch protection. The Codex fallback does not read these prompts, and a section can be renamed or removed only after repositories stop using it.
