import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import { RUNNER_ROOT_SECRET_DIRS } from "../runner-files.ts";
import type { writeLimits } from "./shell-isolation.ts";

// https://code.claude.com/docs/en/settings-reference#sandboxed-commands-under-the-block
export const READ_BLOCKED_ROOTS: readonly string[] = Object.freeze([
  "/Users",
  "/home",
  "/root",
  "/Volumes",
  "/mnt",
  "/media",
  "/run/media",
  "/srv",
]);

export function underReadBlockedRoot(dir: string, home = ""): boolean {
  const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p));
  const resolved = real(dir);
  const roots = [...READ_BLOCKED_ROOTS];
  if (home.trim() !== "") roots.push(real(home.trim()));
  return roots.some((root) => resolved === root || resolved.startsWith(`${root}/`));
}

// First version with the read block: https://code.claude.com/docs/en/settings-reference#permissions-blockreadsoutsideworkingdirectories
const READ_BLOCK_MIN_CLI: readonly number[] = Object.freeze([2, 1, 257]);

export function cliSupportsReadBlock(version: string): boolean {
  const parts = version.trim().split(".").map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part))) {
    return false;
  }
  const at = READ_BLOCK_MIN_CLI.findIndex((min, i) => parts[i] !== min);
  return at === -1 || Number(parts[at]) > Number(READ_BLOCK_MIN_CLI[at]);
}

function readDenyRules(paths: readonly string[]): string[] {
  return paths.flatMap((file) =>
    RUNNER_ROOT_SECRET_DIRS.includes(path.basename(file))
      ? [`Read(/${file})`, `Read(/${file}/**)`]
      : [`Read(/${file})`],
  );
}

function containsPath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return containsPath(normA, normB) || containsPath(normB, normA);
}

export function resolveExternalPluginCandidates(
  workingDir: string,
  realWorkingDir: string,
  pluginDirs: readonly string[] | undefined,
): readonly string[] {
  const external: string[] = [];
  for (const dir of pluginDirs ?? []) {
    const candidate = path.resolve(workingDir, dir);
    const realCandidate = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
    if (realCandidate !== realWorkingDir && containsPath(realCandidate, realWorkingDir)) {
      throw new SecurityGuardError(
        "PLUGIN_DIR_CONTAINS_WORKING_DIR",
        `claude-code driver refuses pluginDir "${dir}" because it is an ancestor of workingDir "${workingDir}"`,
      );
    }
    if (!containsPath(realWorkingDir, realCandidate)) {
      external.push(candidate);
    }
  }
  return external;
}

export function resolveSandboxReadOnlyPaths(
  candidates: readonly string[],
  protectedRoots: readonly (string | undefined)[],
): readonly string[] {
  const realProtected = protectedRoots
    .filter((entry): entry is string => entry !== undefined && entry.trim() !== "")
    .map((entry) => (fs.existsSync(entry) ? fs.realpathSync(entry) : path.resolve(entry)));
  const resolved: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (trimmed === "" || !path.isAbsolute(trimmed)) continue;
    const real = fs.existsSync(trimmed) ? fs.realpathSync(trimmed) : path.resolve(trimmed);
    if (realProtected.some((secretRoot) => pathsOverlap(real, secretRoot))) {
      throw new SecurityGuardError(
        "READ_ONLY_PATH_OVERLAPS_SECRET_ROOT",
        `claude-code driver refuses readOnlyPath (${real}) overlapping harness or runner secret root`,
      );
    }
    if (fs.existsSync(real) && !resolved.includes(real)) {
      resolved.push(real);
    }
  }
  return Object.freeze(resolved);
}

export function assertRunnerTempReadBlocked(): void {
  const env = process.env;
  const runnerTemp = (env.RUNNER_TEMP ?? "").trim();
  if (runnerTemp === "" ? env.GITHUB_ACTIONS !== "true" : underReadBlockedRoot(runnerTemp)) {
    return;
  }
  throw new SecurityGuardError(
    "RUNNER_TEMP_OUTSIDE_READ_BLOCK",
    `claude-code driver refuses blockOutsideReads with the sandbox on while RUNNER_TEMP (${runnerTemp}) is outside ${READ_BLOCKED_ROOTS.join(", ")}: sandboxed commands could read the job's other temporary files`,
  );
}

// Why: outside auto mode nothing checks what a shell command sends.
const GITHUB_HOSTS: readonly string[] = Object.freeze(["github.com", "api.github.com"]);

export function buildClaudeSettingsDocument(params: {
  readonly sandboxEnabled: boolean;
  readonly denyRead: readonly string[];
  readonly writeLimits: ReturnType<typeof writeLimits>;
  readonly secretEnvNames: readonly string[];
  readonly readOnlyPaths: readonly string[];
  readonly permissionMode: string | undefined;
  readonly shellReachesAllHosts: boolean;
  readonly blockOutsideReads: boolean | undefined;
  readonly denyRules: readonly string[];
}): Record<string, unknown> {
  const readOnlyWriteDeny = params.readOnlyPaths.flatMap((dir) => [
    `Edit(/${dir}/**)`,
    `Write(/${dir}/**)`,
  ]);
  return {
    disableAllHooks: true,
    cleanupPeriodDays: 1,
    ...(params.sandboxEnabled
      ? {
          sandbox: {
            enabled: true,
            allowUnsandboxedCommands: false,
            autoAllowBashIfSandboxed: false,
            failIfUnavailable: true,
            credentials: {
              envVars: params.secretEnvNames.map((name) => ({ name, mode: "deny" })),
            },
            network: { allowedDomains: params.shellReachesAllHosts ? ["*"] : GITHUB_HOSTS },
            filesystem: {
              allowWrite: params.writeLimits.allowed,
              denyRead: params.denyRead,
              denyWrite: [
                ...params.denyRead,
                ...params.writeLimits.denied,
                ...params.readOnlyPaths,
              ],
              ...(params.readOnlyPaths.length > 0 ? { allowRead: params.readOnlyPaths } : {}),
            },
          },
        }
      : {}),
    permissions: {
      defaultMode: params.permissionMode ?? "acceptEdits",
      deny: [...params.denyRules, ...readDenyRules(params.denyRead), ...readOnlyWriteDeny],
      disableBypassPermissionsMode: "disable",
      // Why: the sandbox limits only the shell, and auto mode may let an edit outside the repository through.
      blockWritesOutsideWorkingDirectories: true,
      ...(params.blockOutsideReads ? { blockReadsOutsideWorkingDirectories: true } : {}),
    },
  };
}
