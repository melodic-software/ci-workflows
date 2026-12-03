# Config Slice

Pure-JS `.factory.json` configuration loader, section validators, defaults, and token-broker grant resolver.

- Zero Node builtins, zero filesystem/process/network imports (safe for token-broker bundling).
- Validates 3-tier `.factory.json` against org defaults (`conveyor.conwip.enabled: false` until Wave 3.0 T25 gate).
- Exported via `@melodic-software/factory-core/config-resolver` and `slices/config/index.mjs`.
