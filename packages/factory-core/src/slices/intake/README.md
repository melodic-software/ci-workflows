# Intake Slice

Untrusted issue triage rules, governance-label boundary, lifecycle dedup/comment rendering, and CONWIP/scope admission policy for `factory-intake.yml`.

- `intake-policy.ts`: Strips governance-reserved labels (`agent-ready`, `work-class:*`, etc.), enforces `needs-human` when allowlisted, and evaluates CONWIP admission with unconditional human/`main`-red/changelog bypass and `.out-of-scope/` filtering.
- `intake-lifecycle.ts`: Computes deterministic title+body SHA-256 hashes, suppresses duplicate intake runs via trusted-bot sticky comment markers, and renders concise sticky triage comments (zero em-dashes).
- Co-located `intake-triage.{md,manifest.json,schema.json}`.
