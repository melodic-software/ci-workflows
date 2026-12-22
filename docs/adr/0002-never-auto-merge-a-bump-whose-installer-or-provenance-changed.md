# Never auto-merge a bump whose installer or provenance changed

Version bumps normally merge on their own once their checks pass, and many then install unattended,
some with administrator rights. But a new release can bring a different installer, which may set the
package up differently. A new download host or publisher, or a lost provenance attestation, can mean
a hijacked package. The bot therefore lists what changed in the pull request and never arms
auto-merge on it. A clean AI review does not lift the hold: this is no longer the install the pin was
adopted with, so someone must merge it on purpose.

## Considered options

- **Hold every bump this way.** Every update would wait, even when its installer had not changed.
- **Compare nothing and rely on the daily configuration re-apply.** A changed installer would set a
  package up differently with nothing flagged.
- **Send these bumps through the Dependabot AI review tier.** That workflow and its threat model
  were written for Dependabot pull requests only.
- **Open them as drafts for the owner.** Every such update would wait on one person.

## Consequences

- The bot only withholds auto-merge. It does not check who merges the pull request or whether they
  read the comparison.
- The review pipeline has its own merge stage, which does not check for this hold. Where that stage is
  on, a manually started review that passes could still merge a held bump.
- A pin whose old release can no longer be read counts as changed, because there is nothing to
  compare.
