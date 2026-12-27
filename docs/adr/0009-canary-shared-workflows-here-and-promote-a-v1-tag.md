# Canary shared workflows here and promote a v1 tag

A merge to `main` reaches every caller at once. After each merge, this repository runs its own shared workflows from the merged commit against the files of `pr-pipeline-sandbox`. Only a commit that passes moves the `v1` tag, always forward; a failure leaves the tag in place and opens one issue. Callers stay on `@main` until the consequences below are done.

## Considered options

- **Dispatch a run inside the sandbox.** Closest to a real caller, but needs a credential for another repository, a wait, and a moving ref, because `uses:` takes no expression.
- **Name the tag `stable`.** The tag ruleset lets the release App write only `v*` tags.
- **Trust the latest runs of caller repositories, on a schedule.** Tried and removed: those runs need not have used the commit.

## Consequences

- The canary runs under this repository's event and identity, so faults in cross-repository access, pull request events, secrets or agent lanes stay unseen.
- A broken sandbox also stops the tag.
- Before a caller moves to `@v1`, these must accept that ref: `_review-verdict`, `incremental-review-verify.ts` and `caller-breaks.cjs` here; the lanes token broker in `azure-iac`, which refuses every tag; and in `standards` `sha-pins.mjs`, the runner policy, `github-actions-workflows.md`, ADR 0010 and the synced caller templates.
