import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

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

// Config files: https://github.com/actions/runner/blob/main/src/Runner.Common/HostContext.cs (GetConfigFile)
export const RUNNER_ROOT_SECRET_ENTRIES: readonly string[] = Object.freeze([
  ".credentials",
  ".credentials_migrated",
  ".credentials_rsaparams",
  ".credential_store",
  ".credential_store.keychain",
  ".certificates",
  ".runner",
  ".runner_migrated",
  ".env",
  ".path",
  ".setup_info",
  "_diag",
]);
const RUNNER_ROOT_SECRET_DIRS: readonly string[] = Object.freeze(["_diag"]);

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

// Denying an absent entry mounts nothing (readDenyTargetOf): https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/linux-sandbox-utils.ts
export function runnerRootDenyRead(runnerRoot: string | undefined): string[] {
  return runnerRoot === undefined
    ? []
    : RUNNER_ROOT_SECRET_ENTRIES.map((entry) => path.join(runnerRoot, entry));
}

export function missingRunnerRootProblem(
  runnerRoot: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
  exists: (file: string) => boolean = fs.existsSync,
): string | undefined {
  if (
    runnerRoot !== undefined ||
    env.GITHUB_ACTIONS !== "true" ||
    env.RUNNER_ENVIRONMENT !== "self-hosted" ||
    platform !== "linux" ||
    exists("/.dockerenv") ||
    exists("/run/.containerenv")
  ) {
    return undefined;
  }
  return "found no Runner.Worker ancestor on a self-hosted Linux runner outside a container, so sandboxed commands could read the runner's registration files";
}

function readDenyRules(paths: readonly string[]): string[] {
  return paths.flatMap((file) =>
    RUNNER_ROOT_SECRET_DIRS.includes(path.basename(file))
      ? [`Read(/${file})`, `Read(/${file}/**)`]
      : [`Read(/${file})`],
  );
}

export function containsPath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function pathsOverlap(a: string, b: string): boolean {
  const normA = path.resolve(a);
  const normB = path.resolve(b);
  return containsPath(normA, normB) || containsPath(normB, normA);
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

export function resolveClaudeAllowedDomains(
  toolProfile: string | undefined,
  allowNetworkHosts: readonly string[],
): readonly string[] {
  const defaultDomains = toolProfile === "readonly-verify" ? [] : ["github.com", "api.github.com"];
  return [...new Set([...defaultDomains, ...allowNetworkHosts])];
}

export function buildClaudeSettingsDocument(params: {
  readonly sandboxEnabled: boolean;
  readonly allowedDomains: readonly string[];
  readonly denyRead: readonly string[];
  readonly readOnlyPaths: readonly string[];
  readonly permissionMode: string | undefined;
  readonly blockOutsideReads: boolean | undefined;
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
            failIfUnavailable: true,
            network: { allowedDomains: params.allowedDomains },
            filesystem: {
              denyRead: params.denyRead,
              ...(params.readOnlyPaths.length > 0
                ? { allowRead: params.readOnlyPaths, denyWrite: params.readOnlyPaths }
                : {}),
            },
          },
        }
      : {}),
    permissions: {
      defaultMode: params.permissionMode ?? "acceptEdits",
      deny: [...readDenyRules(params.denyRead), ...readOnlyWriteDeny],
      ...(params.blockOutsideReads ? { blockReadsOutsideWorkingDirectories: true } : {}),
    },
  };
}
