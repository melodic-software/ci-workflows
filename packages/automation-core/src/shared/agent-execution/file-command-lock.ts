import { type SpawnSyncOptions, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import { FILE_COMMAND_ENV_VARS } from "./constants.ts";
import {
  findTamperedIdentities,
  isPathUnderTampered,
  type LockedPathIdentity,
  neutralizeTamperedArtifacts,
  snapshotLockTargetIdentities,
  verifyLockTargetIdentities,
} from "./lock-target-identity.ts";

export { type LockedPathIdentity, snapshotLockTargetIdentities, verifyLockTargetIdentities };

const BWRAP_RO_BIND_PROBE_ARGS: readonly string[] = Object.freeze([
  "--die-with-parent",
  "--unshare-pid",
  "--dev-bind",
  "/",
  "/",
  "--proc",
  "/proc",
  "--",
  "true",
]);

export type SyncCommandProbe = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) => { readonly status: number | null; readonly error?: Error | undefined };

export interface FileCommandSnapshot {
  readonly file: string;
  readonly content: Buffer;
}

export interface SavedPathMode {
  readonly entry: string;
  readonly mode: number;
}

export function snapshotFileCommands(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): readonly FileCommandSnapshot[] {
  const snapshots: FileCommandSnapshot[] = [];
  for (const name of FILE_COMMAND_ENV_VARS) {
    const file = (baseEnv[name] ?? "").trim();
    if (file === "" || !fs.existsSync(file)) continue;
    snapshots.push(Object.freeze({ file, content: fs.readFileSync(file) }));
  }
  return Object.freeze(snapshots);
}

export function restoreFileCommands(snapshots: readonly FileCommandSnapshot[]): void {
  for (const { file, content } of snapshots) {
    if (!fs.existsSync(file) || !fs.readFileSync(file).equals(content)) {
      fs.writeFileSync(file, content);
    }
  }
}

export function collectLockTargets(params: {
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly snapshots: readonly FileCommandSnapshot[];
  readonly cliDir?: string | undefined;
  readonly extraDirs?: readonly string[] | undefined;
}): readonly string[] {
  const env = params.baseEnv ?? process.env;
  const runnerWorkspace = (env.RUNNER_WORKSPACE ?? "").trim();
  const actionsDir =
    runnerWorkspace === "" ? "" : path.join(path.dirname(runnerWorkspace), "_actions");

  const explicit = [params.cliDir ?? "", ...(params.extraDirs ?? [])]
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const missing = explicit.filter((entry) => !fs.existsSync(entry));
  if (missing.length > 0) {
    throw new SecurityGuardError(
      "LOCK_TARGET_MISSING",
      `read-only-paths entries do not exist: ${missing.join(", ")}`,
    );
  }

  const implicit = [actionsDir, ...params.snapshots.map((item) => item.file)]
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "" && fs.existsSync(entry));

  return Object.freeze([...new Set([...explicit, ...implicit])]);
}

export function restorePathModes(
  modes: readonly SavedPathMode[],
  chmod: (target: string, mode: number) => void = fs.chmodSync,
): void {
  const errors: unknown[] = [];
  for (const { entry, mode } of [...modes].reverse()) {
    try {
      chmod(entry, mode);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        errors.push(error);
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, `failed to restore modes on ${errors.length} locked path(s)`);
  }
}

function isWritableByCurrentUser(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function shouldChmodEntry(
  info: Pick<fs.Stats, "mode" | "uid">,
  currentUid: number | undefined,
): boolean {
  if ((info.mode & 0o222) === 0) return false;
  return currentUid === undefined || info.uid === currentUid;
}

function lockSingleEntry(params: {
  readonly entry: string;
  readonly info: fs.Stats;
  readonly chmod: (target: string, mode: number) => void;
  readonly currentUid: number | undefined;
  readonly saved: SavedPathMode[];
}): void {
  if (!shouldChmodEntry(params.info, params.currentUid)) return;
  const mode = params.info.mode & 0o7777;
  try {
    params.chmod(params.entry, params.info.mode & 0o7555);
    params.saved.push(Object.freeze({ entry: params.entry, mode }));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EPERM" || isWritableByCurrentUser(params.entry)) {
      throw error;
    }
  }
}

export function lockPathsReadOnly(
  targets: readonly string[],
  chmod: (target: string, mode: number) => void = fs.chmodSync,
  currentUid: number | undefined = typeof process.getuid === "function"
    ? process.getuid()
    : undefined,
): readonly SavedPathMode[] {
  const saved: SavedPathMode[] = [];
  const walk = (entry: string): void => {
    const info = fs.lstatSync(entry);
    if (info.isSymbolicLink()) return;
    lockSingleEntry({ entry, info, chmod, currentUid, saved });
    if (info.isDirectory()) {
      for (const name of fs.readdirSync(entry)) {
        walk(path.join(entry, name));
      }
    }
  };
  try {
    for (const target of targets) {
      walk(target);
    }
  } catch (error) {
    restorePathModes(saved, chmod);
    throw error;
  }
  return Object.freeze(saved);
}

export function assertBwrapRoBindAvailable(spawn?: SyncCommandProbe): void {
  const runProbe: SyncCommandProbe =
    spawn ?? ((cmd, args, spawnOpts) => spawnSync(cmd, [...args], spawnOpts));
  const probe = runProbe("bwrap", BWRAP_RO_BIND_PROBE_ARGS, { stdio: "ignore" });
  const errCode = (probe.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === "ENOENT") {
    throw new SecurityGuardError(
      "BWRAP_UNAVAILABLE",
      "bubblewrap (bwrap) is missing: read-only file-command locking requires bwrap --ro-bind",
    );
  }
  if (probe.status !== 0) {
    throw new SecurityGuardError(
      "BWRAP_UNAVAILABLE",
      `bwrap ${BWRAP_RO_BIND_PROBE_ARGS.join(" ")} failed: cannot enforce read-only mount boundary`,
    );
  }
}

export function wrapCommandWithBwrapRoBind(
  command: string,
  args: readonly string[],
  readOnlyPaths: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  if (readOnlyPaths.length === 0) {
    return Object.freeze({ command, args });
  }
  return Object.freeze({
    command: "bwrap",
    args: Object.freeze([
      "--die-with-parent",
      "--unshare-pid",
      "--dev-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      ...readOnlyPaths.flatMap((target) => ["--ro-bind", target, target]),
      "--",
      command,
      ...args,
    ]),
  });
}

function resolveActionsDir(
  baseEnv?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const runnerWorkspace = ((baseEnv ?? process.env).RUNNER_WORKSPACE ?? "").trim();
  if (runnerWorkspace === "") return undefined;
  const actionsDir = path.join(path.dirname(runnerWorkspace), "_actions");
  return fs.existsSync(actionsDir) ? actionsDir : undefined;
}

export async function withFileCommandLock<T>(
  params: {
    readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
    readonly cliDir?: string | undefined;
    readonly extraDirs?: readonly string[] | undefined;
  },
  fn: (lockedTargets: readonly string[]) => Promise<T>,
): Promise<T> {
  const snapshots = snapshotFileCommands(params.baseEnv);
  const actionsDir = resolveActionsDir(params.baseEnv);
  const targets = collectLockTargets({
    baseEnv: params.baseEnv,
    snapshots,
    cliDir: params.cliDir,
    extraDirs: params.extraDirs,
  });
  const chmodTargets = collectLockTargets({
    baseEnv: params.baseEnv,
    snapshots,
    cliDir: params.cliDir,
  });
  const savedModes = lockPathsReadOnly(chmodTargets);
  let fnResult: T | undefined;
  let fnError: unknown;
  let fnFailed = false;
  let tamperedPaths: readonly string[] = [];
  let tamperError: SecurityGuardError | undefined;
  let restoreError: unknown;
  let restoreFailed = false;
  try {
    const identities = snapshotLockTargetIdentities(targets);
    try {
      fnResult = await fn(targets);
    } catch (error) {
      fnError = error;
      fnFailed = true;
    }
    const tampered = findTamperedIdentities(identities);
    if (tampered.length > 0) {
      tamperedPaths = tampered.map((item) => item.path);
      const summary = tampered.map((item) => `${item.path}: ${item.reason}`).join("; ");
      tamperError = new SecurityGuardError(
        "LOCK_TARGET_TAMPERED",
        `locked target or ancestor directory was renamed/replaced during execution: ${summary}`,
      );
    }
  } finally {
    if (tamperError !== undefined) {
      const unneutralized = neutralizeTamperedArtifacts({
        snapshots,
        actionsDir,
        tamperedPaths,
      });
      if (unneutralized.length > 0) {
        tamperError = new SecurityGuardError(
          "LOCK_TARGET_TAMPERED",
          `${tamperError.message}; failed to neutralize tampered path(s): ${unneutralized.join(", ")}`,
        );
      }
    }
    const safeModes = savedModes.filter((item) => !isPathUnderTampered(item.entry, tamperedPaths));
    const safeSnapshots = snapshots.filter(
      (item) => !isPathUnderTampered(item.file, tamperedPaths),
    );
    try {
      try {
        restorePathModes(safeModes);
      } finally {
        restoreFileCommands(safeSnapshots);
      }
    } catch (error) {
      restoreError = error;
      restoreFailed = true;
    }
  }
  if (tamperError !== undefined) {
    throw tamperError;
  }
  if (restoreFailed) {
    throw restoreError;
  }
  if (fnFailed) {
    throw fnError;
  }
  return fnResult as T;
}
