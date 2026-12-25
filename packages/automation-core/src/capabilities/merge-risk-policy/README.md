# merge-risk-policy

Pure TypeScript threat-model-aware merge-risk policy engine separating three orthogonal dimensions (**Actor Trust** × **Change Direction** × **Blast Radius / Reversibility**) into a 3-tier configurable decision (`allow`, `allow-with-digest`, `hold-critical`) with a SHA-bound auditable **Owner-Release Contract** and structured async risk digest renderer.

## Modules

- `types.ts`: Orthogonal dimension IR, policy configuration, owner-release contract, and digest payload types.
- `actor-trust.ts`: Evaluates `untrusted-external`, `verified-dependabot`, `org-automation-bot`, and `trusted-owner`.
- `change-direction.ts`: Classifies diff hunks as `permission-widening`, `control-weakening`, `cost-increasing`, `control-hardening`, or `neutral-or-docs`.
- `blast-radius.ts`: Classifies touched and renamed paths as `reversible-local`, `reversible-ci`, `trust-root-control-plane`, or `irreversible-live-prod`.
- `owner-release.ts`: Verifies SHA-bound owner release receipts (approved owner review, `/release-hold <sha>`, or `<!-- owner-risk-release sha=<40-hex> -->`).
- `policy-matrix.ts`: Combines dimensions into `allow`, `allow-with-digest`, or `hold-critical`.
- `digest-renderer.ts`: Builds structured JSON/Markdown async awareness digests.
