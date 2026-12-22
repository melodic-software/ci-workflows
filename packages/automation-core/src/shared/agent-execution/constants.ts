/**
 * Shared security, path-isolation, and runtime constants for Zone 2/3 agent execution.
 */

export const SAFE_STAGE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;

export const DEFAULT_MAX_TURNS = 25;
export const DEFAULT_TIMEOUT_MINUTES = 45;
export const DEFAULT_COMMAND_TIMEOUT_MS = DEFAULT_TIMEOUT_MINUTES * 60_000;
export const DEFAULT_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

export const SEAL_ALGORITHM_ID = "X25519-HKDF-SHA256-AES-256-GCM";
export const SEAL_FORMAT_VERSION = 1;

export const OWNED_CLI_FLAGS_TO_REJECT: ReadonlySet<string> = new Set([
  "--dangerously-skip-permissions",
  "--yolo",
  "--no-sandbox",
  "--approval-mode=yolo",
]);

export const SAFE_BASE_ENV_KEYS: readonly string[] = Object.freeze([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);

export const STRIPPED_PROVIDER_ENV_KEYS: readonly string[] = Object.freeze([
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
]);
