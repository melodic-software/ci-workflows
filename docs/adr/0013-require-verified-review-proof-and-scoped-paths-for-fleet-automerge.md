# Require verified review proof and scoped paths for fleet automerge

`pr-automerge-dependabot-fleet.yml` decides with read-only tokens, mints a write token only for what it decided, and checks proof, paths, and holds again just before each merge.

- **Review proof:** Session pull requests (when `session-pull-requests: true`) and review-tier Dependabot updates need a run of the shared review workflow on `@main` for the exact commit and default branch, whose review file says both reviews passed (for a session, security may be a docs-only skip). Comments, labels, check names, carried passes, and `automation-review-nonpass-state-*` caches prove nothing. A follow-up review builds only on a completed code review of the whole change, run with the base branch's review workflow file. The newest run decides, unless it left neither review file nor verdict job. In `ci-workflows`, hand-started reviews are no proof: `$/` records a commit, not `@main`.
- **Coverage and Dependabot:** Session merges need every change shown to a reviewer in full, except pure renames, identical copies, and plain files in `stages.diff-partitioning.skipPaths`; a verified owner release can stand in for the verdicts, not for coverage. Every Dependabot update may only modify its ecosystem's dependency files; review-tier ones also need zero findings, without Codex or a docs-only skip.
- **Path and size holds:** Paths in `.github/actions/automerge-dependabot/merge-paths.json`, `automation.json` review, merge, or scan settings, workflow files using `environment:` (before or after), and 300+ changed files leave the merge to a session or owner. A private repository lists its own paths in `.github/merge-paths.json` on the default branch; without that file, nothing merges there. Drafts, hold labels, a changed base, another base for the same branch, two failed queue runs of a commit (any two removals for Dependabot), and owner-decision labels (even after removal) hold a merge.

## Considered options

- **Arm GitHub's auto-merge.** It persists across later pushes. The job disarms it on refused Dependabot updates, unless a person armed it.
- **Trust PR comments, labels, or check names as review proof.** They can be forged or outlive a commit.

## Consequences

- `automation.json` merge switches do not control this job; disabling its caller in `melodic-software/standards` stops all fleet merges.
