/**
 * Shared constants for concrete `AgentAdapter` implementations (`claude`, `codex`, `gemini`, `custom-command`).
 */

export const ADAPTER_OUTPUT_FILES = Object.freeze({
  TRANSCRIPT: /** @type {const} */ ("transcript.jsonl"),
  STRUCTURED_OUTPUT: /** @type {const} */ ("structured-output.json"),
});

export const SANDBOX_MODES = Object.freeze({
  BWRAP: /** @type {const} */ ("bwrap"),
  EXTERNAL: /** @type {const} */ ("external"),
});

export const ADAPTER_ERROR_CODES = Object.freeze({
  POLICY_DENIED: /** @type {const} */ ("policy-denied"),
  INFRA: /** @type {const} */ ("infra"),
  OTHER: /** @type {const} */ ("other"),
  AUTH: /** @type {const} */ ("auth"),
});

export const PRIVATE_DIR_MODE = 0o700;

export const PRIVATE_FILE_MODE = 0o600;
