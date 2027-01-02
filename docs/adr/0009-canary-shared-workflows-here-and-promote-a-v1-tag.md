# Canary shared workflows here and promote a v1 tag

Callers use `@v1`, so a merge to `main` reaches them only after a canary passes. After a merge, that commit's shared workflows run here against one commit of `pr-pipeline-sandbox`. Only a trusted run that passes moves the `v1` tag, always forward. A failure leaves the tag in place and opens one issue, which closes once a newer run passes and `v1` includes the failed commit. Waiting merges queue (`queue: max`).

## Considered options

- **Dispatch a run inside the sandbox.** Closest to a real caller, but needs another credential, a wait and a moving ref.
- **Name the tag `stable`.** The tag ruleset lets the release App write only `v*` tags.
- **Trust the latest runs of caller repositories, on a schedule.** Those runs need not have used the commit.

## Consequences

- The canary runs under this repository's event and identity, so faults in cross-repository access, pull request events, secrets or agent lanes stay unseen.
- A broken sandbox, or automation switched off, also stops the tag.

## Confirmation

- [`release-tag-stable.yml`](../../.github/workflows/release-tag-stable.yml)
- [`policy.test.cjs`](../../.github/actions/promote-stable-tag/policy.test.cjs)
- [`run.test.cjs`](../../.github/actions/promote-stable-tag/run.test.cjs)
