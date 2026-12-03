# Work Slice

Dynamic WIP slot allocation and `work-resolve` prompt/schema contracts for `factory-work.yml`.

- `wip-slots.mjs`: Assigns lowest free dynamic `slot-1..N` prioritizing CONWIP bypass items (human-authored issues, `main`-red bugs, changelogs) and issue priority.
- Co-located `work-resolve.{md,manifest.json,schema.json}`.
