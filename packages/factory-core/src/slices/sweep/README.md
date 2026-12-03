# Sweep Slice

Tier-2 periodic post-merge batch `/simplify` plus Wave 3.1 pull-based CONWIP replenishment (`L=10` / `H=25`), config-gated via `.factory.json`:

- `conwip-replenishment.mjs`: Ready-queue pull (`L=10`/`H=25`) with unconditional bypass for human-authored issues, `main`-red bugs, and changelogs.
- `findings-buffer.mjs`: Aggregates recurring scanner findings (`N >= threshold`) into 1 root-cause lint/architecture fix proposal.
- `scope-filter.mjs`: Parses `.out-of-scope/*.md` and `SCOPE.md` so declined items are never re-proposed.
- Co-located `sweep-simplify.{md,manifest.json,schema.json}`.
