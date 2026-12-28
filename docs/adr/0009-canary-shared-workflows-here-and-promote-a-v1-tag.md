# Canary shared workflows here and promote a v1 tag

A merge to `main` reaches every caller at once. After a merge, that commit's shared workflows run here against one commit of `pr-pipeline-sandbox`. Only a trusted run that passes moves the `v1` tag, always forward. A failure leaves the tag in place and opens one issue, which closes once a newer run passes and `v1` includes the failed commit. Waiting merges queue (`queue: max`). Callers stay on `@main` until the consequences below are done.

## Considered options

- **Dispatch a run inside the sandbox.** Closest to a real caller, but needs another credential, a wait and a moving ref.
- **Name the tag `stable`.** The tag ruleset lets the release App write only `v*` tags.
- **Trust the latest runs of caller repositories, on a schedule.** Those runs need not have used the commit.

## Consequences

- The canary runs under this repository's event and identity, so faults in cross-repository access, pull request events, secrets or agent lanes stay unseen.
- A broken sandbox, or automation switched off, also stops the tag.
- Before a caller moves to `@v1`, these must accept that ref: `_review-verdict`, `incremental-review-verify.ts` and `caller-breaks.cjs` here; the lanes token broker in `azure-iac`, which refuses every tag; and in `standards` `sha-pins.mjs`, the runner policy, `github-actions-workflows.md`, ADR 0010 and the synced caller templates.
