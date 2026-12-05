# Adapters Slice

`AgentAdapter` port, composable GoF middleware pipeline (`createAgentPipeline`), canonical capability vocabulary, and four thin concrete provider adapters (`claude`, `codex`, `gemini`, `custom-command`).

- `pipeline.ts` & `middleware/`: Composable decorators (`withTraceContext`, `withOtelTelemetry`, `withExternalSandbox`, `withErrorClassifier`, `withStreamParser`, `withSecretScrub`) wrapped around thin terminal runners.
- `capabilities.ts`: Provider-agnostic capability vocabulary (`read`, `search`, `edit`, `write`, `shell`, `web`) with bidirectional mapping to/from legacy Claude and native Gemini tool names.
- `claude-adapter.mjs`, `codex-adapter.mjs`, `gemini-adapter.mjs`, `custom-command-adapter.mjs`: Single-responsibility CLI argument and isolated environment adapters (`<180 LOC` each).
- `sandbox-command.mjs` & `adapter-security.mjs`: Fail-closed bubblewrap (`--unshare-net`, `.git` mount protection), external sandbox assertions, symlink/traversal guards, and credential redaction.
- `stream-parser.mjs` & `adapter-registry.mjs`: NDJSON stream parser and `resolveAgentAdapter` / `resolveStageAdapterConfig` registry.
