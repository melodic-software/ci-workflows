import { spawnSync } from "node:child_process";
import fs from "node:fs";

import { type AuthMode, SecurityGuardError } from "#shared/kernel/index.ts";

import type { SyncCommandProbe } from "./file-command-lock.ts";
import type { HarnessDriver } from "./harnesses/types.ts";

export {
  assertBwrapRoBindAvailable,
  collectLockTargets,
  type FileCommandSnapshot,
  type LockedPathIdentity,
  lockPathsReadOnly,
  restoreFileCommands,
  restorePathModes,
  type SavedPathMode,
  type SyncCommandProbe,
  snapshotFileCommands,
  snapshotLockTargetIdentities,
  verifyLockTargetIdentities,
  withFileCommandLock,
  wrapCommandWithBwrapRoBind,
} from "./file-command-lock.ts";

const DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock";
const BWRAP_PROBE_ARGS: readonly string[] = Object.freeze([
  "--unshare-pid",
  "--dev-bind",
  "/",
  "/",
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

export interface IsolationVerificationOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly spawn?: SyncCommandProbe | undefined;
  readonly dockerSocket?: string | undefined;
  readonly checkBwrap?: boolean | undefined;
  readonly checkSocat?: boolean | undefined;
  readonly managedSettingsValidator?: (() => void) | undefined;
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
  readonly authMode?: AuthMode | undefined;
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
            authMode: params.authMode,
            env: probeEnv,
            io: params.probes?.managedSettingsIo,
          })
      : undefined,
  });
}
