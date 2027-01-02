# Security policy

## Reporting a vulnerability

Follow the organization [security policy](https://github.com/melodic-software/.github/blob/main/SECURITY.md)
for private vulnerability reporting and fallback contact details. Include the
affected action or workflow, the referenced commit SHA, and reproduction steps
or proof of concept.

## Supported versions

Repo publishes composite actions and reusable workflows, consumed by
reference. melodic-software consumers reference both at `@v1`, which moves only
after a [canary run](docs/adr/0009-canary-shared-workflows-here-and-promote-a-v1-tag.md)
passes. A fix reaches them on their next run after the tag moves. Where a
consumer still has a `.github/workflows/actions.lock`, that lock holds the
actions it calls directly at one commit, so a fix to one of those arrives only
when the lock advances, normally in the repository's next standards sync. Other
consumers should pin a commit SHA, which GitHub calls
["the safest option for stability and security"](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#calling-a-reusable-workflow).

## How to consume securely

- **Outside melodic-software, pin by full commit SHA**, never branch or
  tag: the full-length SHA is the only immutable reference. Keep this
  repository out of Dependabot's `github-actions` updates (an `ignore`
  entry) and move the pin by reviewed pull request.
- **Set least-privilege `permissions:` in your own jobs.** Composite action
  runs inline in calling job, inherits that job's `GITHUB_TOKEN` scopes;
  cannot reduce them for you. Start from `permissions: {}`, grant only
  what lane needs.
- **Keep default workflow token read-only** at org and repo level,
  grant write scopes per job only where required.
