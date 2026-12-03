# Dossier Slice

Wave 3.2 parallel-read / atomic-push dossier state machine and `verify-existing-fix` pivot helpers for `factory-dossier.yml`.

- `dossier-state-machine.mjs`: Disjoint parallel phases (`explore.md`, `research.md`), `prototype` chaining after `explore`, command -> event label transitions, atomic `fetch --rebase` + `--force-with-lease` push state, and compensation-required tracker rollback planning.
- `verify-existing-fix.mjs`: Pivots to verification mode when an open PR or merged commit already addresses the issue.
- Co-located `dossier-explore.{md,manifest.json,schema.json}` and `dossier-research.{md,manifest.json,schema.json}`.
