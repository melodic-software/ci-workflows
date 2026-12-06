# Dependabot Tier Slice

Policy-driven Dependabot PR tiering (`auto` vs `review`) against `standards` `dependabot-policy/policy.json` and optional `.factory.json` overrides. Zero Node builtins, zero I/O.

- `dependabot-tier.ts`: Fail-closed classifier (`classifyDependabotPr`) and protected-path matcher (`findDependabotProtectedPaths`, `DEPENDABOT_PROTECTED_PATH_PATTERNS`).
- `dependabot-metadata.ts`: Pure Dependabot commit metadata and semver-bump parser (`parseDependabotCommitMetadata`).
