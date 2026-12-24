# `architecture-scanning`

Zero-I/O Tier 2 architecture scan boundaries, disclosure stripping, optional telemetry hotspot ingestion, and deduplicated proposal planning.

## Exports

- `evaluateArchitectureBoundaries`: checks cross-slice imports, deep relative traversals, legacy imports, and `< 400 LOC` module budgets.
- `dropSecurityDisclosures` / `normalizeArchitectureScanOutput` / `buildSealedDisclosuresPayload`: deterministically strips security disclosures and hidden HTML comments from public proposals/gaps, escapes and judges comment markers in code like other text, and prepares an X25519-sealable private envelope payload.
- `extractTelemetryHotspots`: tolerantly ingests optional `telemetry-summary.v1.json` signals and degrades cleanly when absent.
- `planArchitectureProposals` / `renderArchitectureProposalIssue` / `renderArchitectureSummaryCard`: deduplicates open/recent proposal issues, enforces capacity budgets, and formats sanitized Tier 2 issue bodies and `<!-- automation-scan-architecture -->` summary cards.
