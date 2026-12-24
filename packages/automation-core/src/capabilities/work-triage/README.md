# `work-triage`

Zero-I/O work-item admission, deduplication, preclassification, and `#1454`/`#1456` investigation-chain routing capability.

## Exports

- `evaluateWorkTriageDeduplication`: skips triage when work items are closed, already linked to active open PRs, or unchanged by body SHA-256.
- `evaluateWorkTriageAdmission` & `preclassifyWorkTriage`: verifies trust, issue holds (including `session-owned`), and acceptance criteria without `"fast"` tier defaults.
- `evaluateTriageInvestigationChain`, `buildTriageInvestigationHandoffPayload`, `resolveTriageInvestigationHandoff`: enforces single-owner `exploration` -> `research` -> `work-implementation` transitions using opaque string `WorkItemId`.
- `renderTriageComment`: renders `<!-- automation-work-triage -->` sticky cards.
