import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ACTION_DIR = path.dirname(fileURLToPath(import.meta.url));
const MANAGED_SETTINGS_DIR = "/etc/claude-code";
const MANAGED_SETTINGS_FILE = `${MANAGED_SETTINGS_DIR}/managed-settings.json`;
const DROP_IN_DIR = `${MANAGED_SETTINGS_DIR}/managed-settings.d`;
const SUDO_ERROR =
  "::error title=apply-claude-managed-settings::sudo is unavailable: run apply-claude-managed-settings before runner isolation\n";

export interface ApplyDeps {
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: {
      readonly env: NodeJS.ProcessEnv;
      readonly input?: string;
      readonly encoding: "utf8";
    },
  ) => Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr">;
  readonly writeStdout?: (chunk: string) => void;
  readonly writeStderr?: (chunk: string) => void;
  readonly actionDir?: string;
  readonly nodePath?: string;
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly input?: string;
    readonly encoding: "utf8";
  },
): Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr"> {
  return spawnSync(command, [...args], {
    env: options.env,
    ...(options.input !== undefined ? { input: options.input } : {}),
    encoding: options.encoding,
  });
}

function requireSudo(
  env: NodeJS.ProcessEnv,
  spawn: NonNullable<ApplyDeps["spawn"]>,
  writeStdout: (chunk: string) => void,
): boolean {
  const probe = spawn("sudo", ["-n", "true"], { env, encoding: "utf8" });
  if (probe.status !== 0) {
    writeStdout(SUDO_ERROR);
    return false;
  }
  return true;
}

function runSudoOrFail(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  spawn: NonNullable<ApplyDeps["spawn"]>,
  writeStderr: (chunk: string) => void,
  input?: string,
): number {
  const result = spawn("sudo", args, {
    env,
    encoding: "utf8",
    ...(input !== undefined ? { input } : {}),
  });
  if (result.status !== 0) {
    if (result.stderr) writeStderr(result.stderr);
    return result.status ?? 1;
  }
  return 0;
}

export function applyManagedSettings(
  env: NodeJS.ProcessEnv,
  deps: ApplyDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const writeStdout =
    deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeStderr =
    deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  const actionDir = deps.actionDir ?? ACTION_DIR;
  const nodePath = deps.nodePath ?? process.execPath;

  const validator = path.join(
    actionDir,
    "..",
    "run-claude-cli",
    "managed-settings.cjs",
  );
  const check = spawn(nodePath, [validator], { env, encoding: "utf8" });
  if (check.stdout) writeStdout(check.stdout);
  if (check.stderr) writeStderr(check.stderr);
  if (check.status !== 0) return check.status ?? 1;

  if (!requireSudo(env, spawn, writeStdout)) return 1;

  const mkdirRc = runSudoOrFail(
    [
      "install",
      "-d",
      "-o",
      "root",
      "-g",
      "root",
      "-m",
      "755",
      MANAGED_SETTINGS_DIR,
    ],
    env,
    spawn,
    writeStderr,
  );
  if (mkdirRc !== 0) return mkdirRc;

  const settings = `${env.SETTINGS ?? ""}\n`;
  const teeRc = runSudoOrFail(
    ["tee", MANAGED_SETTINGS_FILE],
    env,
    spawn,
    writeStderr,
    settings,
  );
  if (teeRc !== 0) return teeRc;

  const chownRc = runSudoOrFail(
    ["chown", "root:root", MANAGED_SETTINGS_FILE],
    env,
    spawn,
    writeStderr,
  );
  if (chownRc !== 0) return chownRc;

  return runSudoOrFail(
    ["chmod", "644", MANAGED_SETTINGS_FILE],
    env,
    spawn,
    writeStderr,
  );
}

export function applyDropIn(
  env: NodeJS.ProcessEnv,
  deps: ApplyDeps = {},
): number {
  const spawn = deps.spawn ?? defaultSpawn;
  const writeStdout =
    deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk));
  const writeStderr =
    deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  const actionDir = deps.actionDir ?? ACTION_DIR;
  const nodePath = deps.nodePath ?? process.execPath;

  const dropInScript = path.join(actionDir, "drop-in.cjs");
  const check = spawn(nodePath, [dropInScript], { env, encoding: "utf8" });
  if (check.status !== 0) {
    if (check.stdout) writeStdout(check.stdout);
    if (check.stderr) writeStderr(check.stderr);
    return check.status ?? 1;
  }

  if (!requireSudo(env, spawn, writeStdout)) return 1;

  const dropInName = env.DROP_IN_NAME ?? "";
  const target = `${DROP_IN_DIR}/${dropInName}.json`;
  const mkdirRc = runSudoOrFail(
    [
      "install",
      "-d",
      "-o",
      "root",
      "-g",
      "root",
      "-m",
      "755",
      MANAGED_SETTINGS_DIR,
      DROP_IN_DIR,
    ],
    env,
    spawn,
    writeStderr,
  );
  if (mkdirRc !== 0) return mkdirRc;

  const teeRc = runSudoOrFail(
    ["tee", target],
    env,
    spawn,
    writeStderr,
    check.stdout ?? "",
  );
  if (teeRc !== 0) return teeRc;

  const chownRc = runSudoOrFail(
    ["chown", "root:root", target],
    env,
    spawn,
    writeStderr,
  );
  if (chownRc !== 0) return chownRc;

  return runSudoOrFail(["chmod", "644", target], env, spawn, writeStderr);
}

export function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: ApplyDeps = {},
): number {
  const mode = argv[0];
  if (mode === "settings") return applyManagedSettings(env, deps);
  if (mode === "drop-in") return applyDropIn(env, deps);
  const writeStderr =
    deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  writeStderr(
    `apply-claude-managed-settings: expected mode 'settings' or 'drop-in', got ${JSON.stringify(mode ?? "")}\n`,
  );
  return 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2));
}
