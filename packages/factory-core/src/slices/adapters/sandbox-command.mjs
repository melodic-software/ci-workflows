/**
 * Bubblewrap sandbox & `.git` mount protection primitives:
 * - `protectGitMounts`: binds `.git` (plus resolved `gitdir` and `commondir` for worktrees) read-only.
 * - `collectReadOnlyMounts`: aggregates `.git` mounts and validated `readOnlyPaths`.
 * - `buildSandboxCommand`: wraps commands in fail-closed `bwrap` or validates `mode: "external"`.
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import {
  assertSafeSyncOutPath,
  SecurityGuardError,
} from "./adapter-security.mjs";

/** @typedef {import("../../shared/types.js").SandboxPolicy} SandboxPolicy */

const GIT_CONTROL_ENTRIES = Object.freeze([
  "hooks",
  "config",
  "HEAD",
  "objects",
  "commondir",
]);

/**
 * Read a single-line non-empty pointer file without NUL or embedded newlines.
 * @param {string} filePath
 * @param {string} label
 * @returns {string}
 */
function readSingleLinePointer(filePath, label) {
  if (!lstatSync(filePath).isFile()) {
    throw new SecurityGuardError(
      "git-file-invalid",
      `${label} must be a regular file: ${filePath}`,
    );
  }
  const raw = readFileSync(filePath, "utf8").replace(/\r?\n$/u, "");
  if (raw.trim() === "" || /[\r\n\0]/u.test(raw)) {
    throw new SecurityGuardError(
      "git-file-invalid",
      `malformed ${label}: ${filePath}`,
    );
  }
  return raw;
}

/**
 * Validate a real git directory (no symlinked control entries) and return it
 * along with any resolved `commondir` parent directory.
 * @param {string} rawDir
 * @param {boolean} allowCommonDir
 * @returns {string[]}
 */
function inspectGitDirectory(rawDir, allowCommonDir) {
  if (!existsSync(rawDir)) {
    throw new SecurityGuardError(
      "git-file-invalid",
      `git directory does not exist: ${rawDir}`,
    );
  }
  const stat = lstatSync(rawDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SecurityGuardError(
      "git-file-invalid",
      `git directory must be a real directory: ${rawDir}`,
    );
  }
  const realDir = realpathSync(rawDir);
  for (const entry of GIT_CONTROL_ENTRIES) {
    const candidate = path.join(realDir, entry);
    if (existsSync(candidate) && lstatSync(candidate).isSymbolicLink()) {
      throw new SecurityGuardError(
        "git-control-symlink",
        `${entry} inside ${realDir} must not be a symbolic link`,
      );
    }
  }
  const commonFile = path.join(realDir, "commondir");
  if (!allowCommonDir || !existsSync(commonFile)) return [realDir];
  const rawCommon = readSingleLinePointer(commonFile, "commondir").trim();
  const commonMounts = inspectGitDirectory(
    path.resolve(realDir, rawCommon),
    false,
  );
  return [...commonMounts, realDir];
}

/**
 * Return `.git` (plus resolved `gitdir` and `commondir` for gitfile worktrees)
 * to bind read-only, rejecting symlinks and malformed pointers.
 * @param {string} workspaceDir
 * @returns {readonly string[]}
 */
export function protectGitMounts(workspaceDir) {
  const root = realpathSync(path.resolve(workspaceDir));
  const gitPath = path.join(root, ".git");
  if (!existsSync(gitPath)) return Object.freeze([]);
  const gitStat = lstatSync(gitPath);
  if (gitStat.isSymbolicLink()) {
    throw new SecurityGuardError(
      "git-symlink",
      `.git inside ${root} must not be a symbolic link`,
    );
  }
  if (gitStat.isDirectory()) {
    return Object.freeze([...new Set(inspectGitDirectory(gitPath, true))]);
  }
  const match = /^gitdir:\s+(.+)$/u.exec(
    readSingleLinePointer(gitPath, ".git gitfile"),
  );
  if (!match) {
    throw new SecurityGuardError(
      "git-file-invalid",
      `malformed .git gitfile inside ${root}`,
    );
  }
  const target = path.resolve(root, /** @type {string} */ (match[1]).trim());
  return Object.freeze([
    ...new Set([gitPath, ...inspectGitDirectory(target, true)]),
  ]);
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
 * Resolve every read-only path enforced by a `SandboxPolicy`: `.git` mounts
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
 * `.git` mounts, `readOnlyPaths`, and `--unshare-net`, or validate explicit
 * `mode: "external"` policies when an outer harness owns isolation.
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
