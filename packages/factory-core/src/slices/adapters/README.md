# Adapters Slice

`AgentAdapter` port, composable GoF middleware pipeline (`createAgentPipeline`), canonical capability vocabulary, and four thin concrete provider adapters (`claude`, `codex`, `gemini`, `custom-command`).

- `pipeline.ts` & `middleware/`: Composable decorators (`withTraceContext`, `withOtelTelemetry`, `withOtlpReceiver`, `withTranscriptSealing`, `withExternalSandbox`, `withErrorClassifier`, `withStreamParser`, `withSecretScrub`) wrapped around thin terminal runners.
- `provider-catalog.ts`: Single declarative provider metadata catalog (`PROVIDER_CATALOG`, `SUPPORTED_PROVIDERS`, `PROVIDER_CREDENTIAL_ENV`, `PROVIDER_GEN_AI_SYSTEM`, credential binding & CLI manifest metadata).
- `transcript-sealer.ts` & `stream-metadata.ts`: X25519 + AES-256-GCM transcript/telemetry sealing (`lane-output/v1`), rate-limit reset extraction (`lane-resets`), model usage, and structured leg-log (`log-file`) parity.
- `capabilities.ts`: Provider-agnostic capability vocabulary (`read`, `search`, `edit`, `write`, `shell`, `web`) with bidirectional mapping to/from legacy Claude and native Gemini tool names.
- `claude-adapter.mjs`, `codex-adapter.mjs`, `gemini-adapter.mjs`, `custom-command-adapter.mjs`: Single-responsibility CLI argument and isolated environment adapters (`<180 LOC` each).
- `sandbox-command.mjs` & `adapter-security.mjs`: Fail-closed bubblewrap (`--unshare-net`, `.git` mount protection), external sandbox assertions, symlink/traversal guards, and credential redaction.
- `stream-parser.mjs` & `adapter-registry.mjs`: NDJSON stream parser and `resolveAgentAdapter` / `resolveStageAdapterConfig` registry.
