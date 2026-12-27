import { type SpawnSyncOptions, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

import { FILE_COMMAND_ENV_VARS } from "./constants.ts";
import type { HarnessDriver } from "./harnesses/types.ts";

const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";
const BWRAP_PROBE_ARGS: readonly string[] = Object.freeze([
  "--unshare-pid",
  "--dev-bind",
  "/",
  "/",
  "true",
]);
const BWRAP_RO_BIND_PROBE_ARGS: readonly string[] = Object.freeze([
  "--die-with-parent",
  "--dev-bind",
  "/",
  "/",
  "--",
  "true",
]);

export const DANGEROUS_AMBIENT_ENV_KEYS: ReadonlySet<string> = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
]);

export type SyncCommandProbe = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) => { readonly status: number | null; readonly error?: Error | undefined };

export interface IsolationVerificationOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly spawn?: SyncCommandProbe | undefined;
  readonly dockerSocket?: string | undefined;
  readonly checkBwrap?: boolean | undefined;
  readonly checkSocat?: boolean | undefined;
  readonly managedSettingsValidator?: (() => void) | undefined;
}

export interface FileCommandSnapshot {
  readonly file: string;
  readonly content: Buffer;
}

export interface SavedPathMode {
  readonly entry: string;
  readonly mode: number;
}

export function verifyAmbientEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const unsafe = Object.keys(env)
    .filter((name) => {
      const upper = name.toUpperCase();
      return (
        DANGEROUS_AMBIENT_ENV_KEYS.has(upper) || (upper.endsWith("_PROXY") && upper !== "NO_PROXY")
      );
    })
    .filter((name) => (env[name] ?? "") !== "")
    .sort((left, right) => (left < right ? -1 : 1));
  if (unsafe.length > 0) {
    throw new SecurityGuardError(
      "UNSAFE_AMBIENT_ENVIRONMENT",
      `step environment sets dangerous variable(s) ${unsafe.join(", ")}: refuse isolated agent execution`,
    );
  }
}

function isSocketWritable(socketPath: string): boolean {
  if (!fs.existsSync(socketPath)) return false;
  try {
    fs.accessSync(socketPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function probeSandboxBinaries(
  runProbe: SyncCommandProbe,
  checkBwrap: boolean,
  checkSocat: boolean,
): void {
  if (checkBwrap) {
    const probe = runProbe("bwrap", BWRAP_PROBE_ARGS, { stdio: "ignore" });
    const errCode = (probe.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === "ENOENT") {
      throw new SecurityGuardError(
        "BWRAP_UNAVAILABLE",
        "bubblewrap (bwrap) is missing: isolated execution requires bubblewrap",
      );
    }
    if (probe.status !== 0) {
      throw new SecurityGuardError(
        "BWRAP_UNAVAILABLE",
        `bwrap ${BWRAP_PROBE_ARGS.join(" ")} failed: bubblewrap cannot create a PID namespace`,
      );
    }
  }
  if (checkSocat) {
    const socat = runProbe("socat", ["-V"], { stdio: "ignore" });
    const errCode = (socat.error as NodeJS.ErrnoException | undefined)?.code;
    if (socat.error || socat.status !== 0) {
      throw new SecurityGuardError(
        "SOCAT_UNAVAILABLE",
        `socat is missing or failed (${errCode ?? `exit ${socat.status}`}): sandbox network proxy requires socat`,
      );
    }
  }
}

export function verifyHostIsolation(options: IsolationVerificationOptions = {}): void {
  const env = options.env ?? process.env;
  const runProbe: SyncCommandProbe =
    options.spawn ?? ((cmd, args, spawnOpts) => spawnSync(cmd, [...args], spawnOpts));
  const dockerSocket = options.dockerSocket ?? DEFAULT_DOCKER_SOCKET;

  verifyAmbientEnvironment(env);
  options.managedSettingsValidator?.();

  if (runProbe("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0) {
    throw new SecurityGuardError(
      "SUDO_AVAILABLE",
      "sudo still works without a password: run runner isolation before executing the agent",
    );
  }
  if (isSocketWritable(dockerSocket)) {
    throw new SecurityGuardError(
      "DOCKER_SOCKET_WRITABLE",
      `${dockerSocket} is writable: runner isolation must remove docker access`,
    );
  }
  probeSandboxBinaries(runProbe, options.checkBwrap ?? true, Boolean(options.checkSocat));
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

export interface IsolationProbeOverrides {
  readonly spawn?: SyncCommandProbe | undefined;
  readonly dockerSocket?: string | undefined;
  readonly checkBwrap?: boolean | undefined;
  readonly checkSocat?: boolean | undefined;
  readonly managedSettingsIo?: Readonly<Record<string, unknown>> | undefined;
}

export function verifyDriverHostIsolation(params: {
  readonly driver: HarnessDriver;
  readonly sandboxMode: "bwrap" | "external" | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly managedSettingsPath?: string | undefined;
  readonly probes?: IsolationProbeOverrides | undefined;
}): void {
  const probeEnv = params.baseEnv ?? process.env;
  verifyHostIsolation({
    env: probeEnv,
    spawn: params.probes?.spawn,
    dockerSocket: params.probes?.dockerSocket,
    checkBwrap: params.probes?.checkBwrap ?? true,
    checkSocat: params.probes?.checkSocat ?? params.sandboxMode !== "external",
    managedSettingsValidator: params.driver.verifyManagedSettings
      ? () =>
          params.driver.verifyManagedSettings?.({
            managedSettingsPath: params.managedSettingsPath,
            env: probeEnv,
            io: params.probes?.managedSettingsIo,
          })
      : undefined,
  });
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
      "--dev-bind",
      "/",
      "/",
      ...readOnlyPaths.flatMap((target) => ["--ro-bind", target, target]),
      "--",
      command,
      ...args,
    ]),
  });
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
  const targets = collectLockTargets({
    baseEnv: params.baseEnv,
    snapshots,
    cliDir: params.cliDir,
    extraDirs: params.extraDirs,
  });
  const savedModes = lockPathsReadOnly(targets);
  try {
    return await fn(targets);
  } finally {
    try {
      restorePathModes(savedModes);
    } finally {
      restoreFileCommands(snapshots);
    }
  }
}
