# Architecture Scan

## Objective

Perform a read-only Tier 2 architecture review of the target repository partition to identify high-leverage maintainability improvements: boundary leaks, shallow modules, structural duplication, tight coupling, and reliability hotspots.

## Inputs

- `.automation-context/context.json`: scan partition scope, repository config summary, and optional `telemetryHotspots` (advisory signal from `telemetry-summary.v1.json` when available; ignore cleanly if empty).
- Current checked-out repository files within the partition scope.

## Rules

1. Stay strictly read-only: never edit files, write patches, or execute mutating commands.
2. Inspect real source and test files before making any claim; every proposal must cite verified repository `target_paths` and exact `path:line` items in `evidence`.
3. Never include secrets, tokens, internal exploit payloads, or vulnerability remediation disclosures in public `proposals`. If you observe a potential security issue, set `security_sensitive: true` and `category: "security"` so the control runner routes it exclusively into the X25519-sealed private envelope.
4. Keep `proposals` concise, actionable, and scoped to clear refactoring seams with verifiable `acceptance_criteria`. Record any partial scan limitations or skipped oversized regions in `gaps`.
5. If the environment or context input is malformed, call `report_harness_problem` (if available) and record concrete strings in `harness_problems`; omit `harness_problems` otherwise.
6. Return one JSON object matching `architecture-scan.schema.json` with zero prose outside JSON.

## Output

Emit valid JSON strictly conforming to the supplied schema.
