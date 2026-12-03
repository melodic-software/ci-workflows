# Lane Prompt Template

## Objective

State the single bounded responsibility of this lane in one sentence.

## Inputs

- Diff or subject context provided by the workflow harness.
- Repository configuration from `.factory.json`.

## Rules

1. Report only defects supported by direct inspection of the files or command output.
2. When `requireRunProvenEvidence` is enabled, attach the exact command and exit status for every blocking finding.
3. Return valid JSON matching the lane's declared `outputSchema`; emit no prose outside the schema fields.

## Output

Produce a single JSON object conforming to `outputSchema`.
