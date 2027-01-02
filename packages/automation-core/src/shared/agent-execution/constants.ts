export const SAFE_STAGE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/u;

export const DEFAULT_MAX_TURNS = 25;
export const DEFAULT_TIMEOUT_MINUTES = 45;
export const DEFAULT_COMMAND_TIMEOUT_MS = DEFAULT_TIMEOUT_MINUTES * 60_000;
export const SAVE_RESERVE_MINUTES = 10;
export const STOP_GRACE_MS = 30_000;
export const OUTPUT_DRAIN_MS = 5000;
export const DEFAULT_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_OUTPUT_MAX_BYTES = 256 * 1024 * 1024;
export const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
export const MAX_RESULT_LINE_BYTES = 4 * 1024 * 1024;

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
  "GITHUB_ACTIONS",
  "CI_REPOSITORY_VISIBILITY",
  "PLAYWRIGHT_BROWSERS_PATH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);

export const STRICT_ISOLATION_STRIPPED_BASE_ENV_KEYS: ReadonlySet<string> = new Set([
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
]);

export const FILE_COMMAND_ENV_VARS: readonly string[] = Object.freeze([
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
]);

export const MAX_EXTRA_ENV_ENTRIES = 32;
export const MAX_EXTRA_ENV_VALUE_BYTES = 4096;
export const SAFE_EXTRA_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

export const ALLOWED_EXTRA_ENV_KEYS: ReadonlySet<string> = new Set([
  "CAPTURE_PROBE_EXTRA_NAMES",
  "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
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
