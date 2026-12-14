/**
 * Adapter security primitives:
 * - `assertSafeSyncOutPath`: blocks symlink escapes, `..` traversal, and NUL bytes.
 * - `assertNoOwnedConfigKeys`: prevents untrusted overrides from clobbering harness-owned keys.
 * - `scrubCredentials`: redacts secret values and token shapes from logs/outputs.
 * - `writeIsolatedOutputFile`: writes parent-owned outputs with `O_CREAT | O_EXCL | O_NOFOLLOW` (0600).
 */

import {
  closeSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdtempSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSensitiveTokens } from "../../shared/token-redaction.ts";

const DEFAULT_OWNED_CONFIG_KEYS = Object.freeze([
  "sandbox",
  "permissions",
  "env.ANTHROPIC_BASE_URL",
  "env.OTEL_EXPORTER_OTLP_ENDPOINT",
]);

const TOKEN_SHAPES = Object.freeze([
  /sk-ant-[A-Za-z0-9_-]{8,}/gu,
  /sk-proj-[A-Za-z0-9_-]{16,}/gu,
  /AIza[0-9A-Za-z_-]{30,}/gu,
  /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/gu,
  /github_pat_[A-Za-z0-9_]{20,}/gu,
]);

export class SecurityGuardError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = "SecurityGuardError";
    this.code = code;
  }
}

/**
 * Validate a relative output path before syncing files out of a sandbox.
 * Blocks NUL bytes, absolute paths, `..` segments, symlinks along the path, and root escapes.
 * @param {string} rootDir
 * @param {string} relativePath
 * @returns {string}
 */
export function assertSafeSyncOutPath(rootDir, relativePath) {
  if (
    typeof relativePath !== "string" ||
    relativePath.trim() === "" ||
    relativePath.includes("\0")
  ) {
    throw new SecurityGuardError(
      "invalid-path",
      "syncOut path must be a non-empty string without NUL bytes",
    );
  }
  if (path.isAbsolute(relativePath)) {
    throw new SecurityGuardError(
      "absolute-path",
      `syncOut path must be relative: ${relativePath}`,
    );
  }
  const normalizedSegments = relativePath.replaceAll("\\", "/").split("/");
  if (normalizedSegments.includes("..")) {
    throw new SecurityGuardError(
      "path-traversal",
      `syncOut path contains traversal segment '..': ${relativePath}`,
    );
  }

  const root = realpathSync(path.resolve(rootDir));
  const resolved = path.resolve(root, relativePath);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new SecurityGuardError(
      "root-escape",
      `syncOut path escapes sandbox root: ${relativePath}`,
    );
  }

  let current = root;
  for (const segment of normalizedSegments) {
    if (segment === "" || segment === ".") continue;
    current = path.join(current, segment);
    if (!existsSync(current)) break;
    if (lstatSync(current).isSymbolicLink()) {
      throw new SecurityGuardError(
        "symlink-blocked",
        `syncOut refuses symbolic link segment: ${relativePath}`,
      );
    }
  }
  return resolved;
}

/**
 * Flatten dotted keys from a nested config object.
 * @param {Record<string, unknown>} obj
 * @param {string} [prefix]
 * @returns {string[]}
 */
function collectDottedKeys(obj, prefix = "") {
  /** @type {string[]} */
  const keys = [];
  for (const [key, value] of Object.entries(obj)) {
    const dotted = prefix ? `${prefix}.${key}` : key;
    keys.push(dotted);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      keys.push(
        ...collectDottedKeys(
          /** @type {Record<string, unknown>} */ (value),
          dotted,
        ),
      );
    }
  }
  return keys;
}

/**
 * Reject consumer/agent config overrides that attempt to set harness-owned keys.
 * @param {Record<string, unknown>} candidate
 * @param {readonly string[]} [ownedKeys]
 */
export function assertNoOwnedConfigKeys(
  candidate,
  ownedKeys = DEFAULT_OWNED_CONFIG_KEYS,
) {
  if (candidate === null || typeof candidate !== "object") return;
  const present = new Set(collectDottedKeys(candidate));
  for (const owned of ownedKeys) {
    for (const key of present) {
      if (key === owned || key.startsWith(`${owned}.`)) {
        throw new SecurityGuardError(
          "owned-config-key",
          `override may not set harness-owned config key "${owned}" (matched "${key}")`,
        );
      }
    }
  }
}

/**
 * Return true when text contains an explicit secret value (>= 8 chars) or any known credential token shape.
 * @param {string} text
 * @param {readonly string[]} [secretValues]
 * @returns {boolean}
 */
export function holdsCredential(text, secretValues = []) {
  for (const pattern of TOKEN_SHAPES) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) {
      pattern.lastIndex = 0;
      return true;
    }
  }
  return secretValues.some(
    (secret) =>
      typeof secret === "string" && secret.length >= 8 && text.includes(secret),
  );
}

/**
 * Redact explicit secrets and known credential token shapes from text.
 * @param {string} text
 * @param {readonly string[]} [secretValues]
 * @returns {string}
 */
export function scrubCredentials(text, secretValues = []) {
  let out = text;
  for (const secret of secretValues) {
    if (typeof secret === "string" && secret.length >= 6) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  for (const pattern of TOKEN_SHAPES) {
    out = out.replaceAll(pattern, "[REDACTED]");
  }
  return redactSensitiveTokens(out);
}

/**
 * Write a parent-owned output file inside a fresh temporary directory outside
 * any agent-writable workspace using `O_CREAT | O_EXCL | O_NOFOLLOW` (mode 0600).
 * @param {string} filename
 * @param {string} content
 * @param {string} [outputDir]
 * @returns {string}
 */
export function writeIsolatedOutputFile(filename, content, outputDir) {
  const dir =
    outputDir ?? mkdtempSync(path.join(os.tmpdir(), "factory-leg-out-"));
  const target = path.join(dir, path.basename(filename));
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(target, flags, 0o600);
  try {
    writeSync(fd, content, undefined, "utf8");
  } finally {
    closeSync(fd);
  }
  return target;
}
