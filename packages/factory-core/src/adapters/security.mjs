/**
 * Sandbox & adapter security primitives:
 * - `protectGitMounts`: enumerates `.git` control overlays to bind read-only.
 * - `assertSafeSyncOutPath`: blocks symlink escapes, `..` traversal, and NUL bytes.
 * - `assertNoOwnedConfigKeys`: prevents untrusted overrides from clobbering harness-owned keys.
 * - `scrubCredentials`: redacts secret values and token shapes from logs/outputs.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";

const GIT_CONTROL_ENTRIES = Object.freeze([
  ".git/hooks",
  ".git/config",
  ".git/HEAD",
  ".git/objects",
]);

const DEFAULT_OWNED_CONFIG_KEYS = Object.freeze([
  "sandbox",
  "permissions",
  "env.ANTHROPIC_BASE_URL",
  "env.OTEL_EXPORTER_OTLP_ENDPOINT",
]);

const TOKEN_SHAPES = Object.freeze([
  /sk-ant-[A-Za-z0-9_-]{8,}/gu,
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
 * Return existing `.git` control paths under `workspaceDir` that must be mounted read-only.
 * Rejects workspaces where `.git` itself is a symlink escaping `workspaceDir`.
 * @param {string} workspaceDir
 * @returns {readonly string[]}
 */
export function protectGitMounts(workspaceDir) {
  const root = realpathSync(path.resolve(workspaceDir));
  const gitPath = path.join(root, ".git");
  if (!existsSync(gitPath)) {
    return Object.freeze([]);
  }
  const gitStat = lstatSync(gitPath);
  if (gitStat.isSymbolicLink()) {
    throw new SecurityGuardError(
      "git-symlink",
      `.git inside ${root} must not be a symbolic link`,
    );
  }
  if (!gitStat.isDirectory()) {
    return Object.freeze([gitPath]);
  }
  /** @type {string[]} */
  const mounts = [];
  for (const rel of GIT_CONTROL_ENTRIES) {
    const candidate = path.join(root, rel);
    if (!existsSync(candidate)) continue;
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new SecurityGuardError(
        "git-control-symlink",
        `${rel} inside ${root} must not be a symbolic link`,
      );
    }
    mounts.push(candidate);
  }
  return Object.freeze(mounts);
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
  return out;
}
