# `research`

Zero-I/O single-owner `#1456` architecture research planning and compensation capability.

## Exports

- `planInvestigationPhases` & `buildInvestigationBranchName`: produces deterministic research phases and sets `investigation/item-<id>` branch naming.
- `planInvestigationCompensation`: plans branch cleanup and escalation steps when research fails mid-flight.
- `renderInvestigationComment`: renders `<!-- automation-research -->` sticky cards.
