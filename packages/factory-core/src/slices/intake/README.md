# Intake Slice

Untrusted issue triage rules, governance-label boundary, and CONWIP/scope admission policy for `factory-intake.yml`.

- `intake-policy.mjs`: Strips governance-reserved labels (`agent-ready`, `work-class:*`, etc.) and evaluates CONWIP admission with unconditional human/`main`-red/changelog bypass and `.out-of-scope/` filtering.
- Co-located `intake-triage.{md,manifest.json,schema.json}`.
