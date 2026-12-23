# Keep write tokens and pull request settings away from agents

An agent that reviews or fixes a pull request works on a checkout of its head, so the author controls what it reads and may control code it runs. The agent's job therefore holds only read access to the repository. A separate job with no model checks the output and applies the patch with a short-lived token. Claude also starts without the checkout's settings, hooks or plugins, because those would run beside the model credential and let a pull request change its own review.

## Considered options

- **Give the agent a short-lived write token and rely on pull request review.** Used earlier. The model could read the token and use it to push to any branch no ruleset protected.
- **Load project settings as Claude does by default.** A pull request could then add a hook or replace a plugin the agent runs.
- **Take the owner threat model and review policy files from whatever branch a pull request targets.** A pull request into an unprotected branch could then rewrite them. They load only from the default branch.
- **Use Anthropic's `claude-security` Action for security review.** It adds agents that challenge each finding. But [its guide](https://github.com/anthropics/claude-plugins-official/blob/main/plugins/claude-security/CI.md) says pull request text can steer the scan, the scan can run the pull request's code, and a review on a public repository can disclose a live vulnerability. Using it only on private repositories would avoid the disclosure, but it still needs metered API billing, which we keep off.

## Consequences

- Code review and security review get no shell. Spec verification and unblocking do, and can run head code, so their lack of a write token is the limit that matters.
- On `pull_request`, some inputs still come from the base branch, which may be unprotected: stage settings in `automation.json`, such as whether a review blocks; the repository's own `REVIEW.md`, which can replace the organization's review criteria; `standards_repository` in `docs/conventions/source-control.yaml`, which can switch those criteria off; and `.github/standards-sync-review-exempt.json`, which decides whether a standards sync pull request is reviewed.
- Accepted risk: isolating Claude on GitHub-hosted runners turns unprivileged user namespaces back on, for head code too.
- Accepted risk: on `pull_request`, GitHub runs the workflow file from the pull request's own copy, so an author who can push a branch here can change the job itself.
