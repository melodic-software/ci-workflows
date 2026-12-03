# Factory CI Prompts

Dedicated CI lane prompt files live here as `.github/prompts/<lane>.md`, paired with a manifest `.github/prompts/<lane>.manifest.json` validated against `schemas/prompt-manifest.v1.schema.json`.

## Rules

- Keep CI prompts out of interactive slash-skill catalogs so human sessions pay zero startup token tax.
- Stay under `3,072` bytes (`3 KB`) per prompt file (progressive disclosure budget).
- Require structured JSON output matched to an explicit schema (`outputSchema`).
- Never embed secrets, machine-specific paths, or invisible/BiDi Unicode characters.
- High-risk verification lanes (`spec-verify`, `blast-radius`) require run-proven command output (`requireRunProvenEvidence: true`).

Validate all prompts and manifests:

```sh
node .github/prompts/validate-prompts.mjs
```
