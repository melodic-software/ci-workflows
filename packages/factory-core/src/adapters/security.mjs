/**
 * Sandbox & adapter security primitives:
 * - `protectGitMounts`: enumerates `.git` control overlays to bind read-only.
 * - `assertSafeSyncOutPath`: blocks symlink escapes, `..` traversal, and NUL bytes.
 * - `assertNoOwnedConfigKeys`: prevents untrusted overrides from clobbering harness-owned keys.
 * - `scrubCredentials`: redacts secret values and token shapes from logs/outputs.
 */

import { spawnSync } from "node:child_process";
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

/** @typedef {import("../types.js").SandboxPolicy} SandboxPolicy */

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

/**
 * Probe whether `bwrap` is runnable on the host.
 * @returns {boolean}
 */
function defaultHasBwrap() {
  const probe = spawnSync("bwrap", ["--version"], { stdio: "ignore" });
  return probe.error === undefined && probe.status === 0;
}

/**
 * Resolve every read-only path enforced by a `SandboxPolicy`: `.git` control mounts
 * plus validated `readOnlyPaths` entries. Rejects symlinks and traversal escapes.
 * @param {SandboxPolicy} policy
 * @returns {readonly string[]}
 */
export function collectReadOnlyMounts(policy) {
  const root = realpathSync(path.resolve(policy.workspaceDir));
  /** @type {Set<string>} */
  const mounts = new Set(protectGitMounts(root));
  for (const entry of policy.readOnlyPaths) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new SecurityGuardError(
        "invalid-readonly-path",
        "sandbox readOnlyPaths entry must be a non-empty string",
      );
    }
    const candidate = path.isAbsolute(entry)
      ? path.resolve(entry)
      : assertSafeSyncOutPath(root, entry);
    if (!existsSync(candidate)) {
      throw new SecurityGuardError(
        "missing-readonly-path",
        `sandbox readOnlyPath does not exist: ${entry}`,
      );
    }
    if (lstatSync(candidate).isSymbolicLink()) {
      throw new SecurityGuardError(
        "symlink-blocked",
        `sandbox readOnlyPath must not be a symbolic link: ${entry}`,
      );
    }
    mounts.add(candidate);
  }
  return Object.freeze([...mounts]);
}

/**
 * Wrap `[command, ...args]` inside a fail-closed bubblewrap sandbox enforcing
 * `.git` control overlays, `readOnlyPaths`, and `--unshare-net`, or validate
 * explicit `mode: "external"` policies when an outer harness owns isolation.
 * @param {SandboxPolicy} policy
 * @param {string} command
 * @param {readonly string[]} args
 * @param {{ readonly hasBwrap?: () => boolean; readonly bwrapBinary?: string }} [options]
 * @returns {{ readonly command: string; readonly args: readonly string[]; readonly readOnlyMounts: readonly string[] }}
 */
export function buildSandboxCommand(policy, command, args, options = {}) {
  const readOnlyMounts = collectReadOnlyMounts(policy);
  const mode = policy.mode ?? "bwrap";
  if (mode === "external") {
    return Object.freeze({
      command,
      args: Object.freeze([...args]),
      readOnlyMounts,
    });
  }
  if (mode !== "bwrap") {
    throw new SecurityGuardError(
      "unsupported-sandbox-mode",
      `unsupported sandbox mode "${String(mode)}"`,
    );
  }
  if (policy.allowNetworkHosts.length > 0) {
    throw new SecurityGuardError(
      "network-policy-unenforceable",
      "allowNetworkHosts requires an external domain-filtering proxy (mode: 'external'); raw bwrap only enforces empty allowNetworkHosts via --unshare-net",
    );
  }
  const hasBwrap = options.hasBwrap ?? defaultHasBwrap;
  if (!hasBwrap()) {
    throw new SecurityGuardError(
      "bwrap-unavailable",
      "bwrap is unavailable; refusing to execute adapter unsandboxed",
    );
  }
  /** @type {string[]} */
  const bwrapArgs = [
    "--unshare-pid",
    "--unshare-net",
    "--die-with-parent",
    "--bind",
    "/",
    "/",
  ];
  for (const mountPath of readOnlyMounts) {
    bwrapArgs.push("--ro-bind", mountPath, mountPath);
  }
  bwrapArgs.push("--", command, ...args);
  return Object.freeze({
    command: options.bwrapBinary ?? "bwrap",
    args: Object.freeze(bwrapArgs),
    readOnlyMounts,
  });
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
