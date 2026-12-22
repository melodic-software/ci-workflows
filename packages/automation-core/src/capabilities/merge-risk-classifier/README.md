# Merge Risk Classifier Capability

Pure, zero-I/O two-layer semantic merge-risk classifier composing deterministic metadata pre-filtering with harness-agnostic frontier classification over the four policy axes (**Risk**, **Architecture**, **Decisions**, **Break-glass**) and SHA-bound intent-aware re-approval (`scopeDeltaChanged`).

## Rollout Mode

Ships default `mode: "advisory"` so precision and recall are calibrated against `evals/pr-review/` before enabling `mode: "enforcing"`.
