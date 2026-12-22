# Red-Main Recovery Capability

Pure, zero-I/O culprit attribution, demotion tracking, and signed auto-revert PR planning for recovering red default branches across `melodic-software` repositories without vendor lock-in.

## Guarantees

- Confirms persistent check failures across re-runs before attributing culprits.
- Attributes a single unique green-to-red first-parent transition (fails closed on ambiguity).
- Prevents revert-of-revert oscillation, enforces daily revert caps and culprit age limits, and labels culprit PRs `post-merge: reverted` while tagging revert PRs `auto-revert` + `break-glass`.
