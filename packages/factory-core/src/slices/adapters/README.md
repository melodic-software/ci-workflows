# Adapters Slice

`AgentAdapter` port and strictly two concrete runtime adapters (`claude` and `custom-command`), isolated from each other.

- `claude-adapter.mjs` & `custom-command-adapter.mjs`: Stdin-piped execution (`shell: false`), credential scrubbing, and isolated output files (`0600`).
- `sandbox-command.mjs`: Fail-closed bubblewrap (`--unshare-net`, `.git` mount protection) and `mode: "external"` policy checks.
- `adapter-security.mjs`: Symlink/path-traversal guards, owned-config-key denial, and credential redaction.
- `stream-parser.mjs`: Stream-level error classifier and main-thread-only `context_window` parser.
- `adapter-registry.mjs`: `resolveAgentAdapter` factory (`claude` | `custom-command`).
