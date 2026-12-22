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

function resolveDeps(deps: ApplyDeps): Required<ApplyDeps> {
  return {
    spawn: deps.spawn ?? defaultSpawn,
    writeStdout:
      deps.writeStdout ?? ((chunk: string) => process.stdout.write(chunk)),
    writeStderr:
      deps.writeStderr ?? ((chunk: string) => process.stderr.write(chunk)),
    actionDir: deps.actionDir ?? ACTION_DIR,
    nodePath: deps.nodePath ?? process.execPath,
  };
}

function requireSudo(
  env: NodeJS.ProcessEnv,
  { spawn, writeStdout }: Required<ApplyDeps>,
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
  { spawn, writeStderr }: Required<ApplyDeps>,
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

interface RootFile {
  readonly directories: readonly string[];
  readonly target: string;
  readonly content: string;
}

function installRootFile(
  { directories, target, content }: RootFile,
  env: NodeJS.ProcessEnv,
  io: Required<ApplyDeps>,
): number {
  if (!requireSudo(env, io)) return 1;

  const mkdirRc = runSudoOrFail(
    ["install", "-d", "-o", "root", "-g", "root", "-m", "755", ...directories],
    env,
    io,
  );
  if (mkdirRc !== 0) return mkdirRc;

  const teeRc = runSudoOrFail(["tee", target], env, io, content);
  if (teeRc !== 0) return teeRc;

  const chownRc = runSudoOrFail(["chown", "root:root", target], env, io);
  if (chownRc !== 0) return chownRc;

  return runSudoOrFail(["chmod", "644", target], env, io);
}

export function applyManagedSettings(
  env: NodeJS.ProcessEnv,
  deps: ApplyDeps = {},
): number {
  const io = resolveDeps(deps);
  const { writeStdout, writeStderr } = io;

  const validator = path.join(
    io.actionDir,
    "..",
    "run-claude-cli",
    "managed-settings.cjs",
  );
  const check = io.spawn(io.nodePath, [validator], { env, encoding: "utf8" });
  if (check.stdout) writeStdout(check.stdout);
  if (check.stderr) writeStderr(check.stderr);
  if (check.status !== 0) return check.status ?? 1;

  return installRootFile(
    {
      directories: [MANAGED_SETTINGS_DIR],
      target: MANAGED_SETTINGS_FILE,
      content: `${env.SETTINGS ?? ""}\n`,
    },
    env,
    io,
  );
}

export function applyDropIn(
  env: NodeJS.ProcessEnv,
  deps: ApplyDeps = {},
): number {
  const io = resolveDeps(deps);
  const { writeStdout, writeStderr } = io;

  const dropInScript = path.join(io.actionDir, "drop-in.cjs");
  const check = io.spawn(io.nodePath, [dropInScript], {
    env,
    encoding: "utf8",
  });
  if (check.status !== 0) {
    if (check.stdout) writeStdout(check.stdout);
    if (check.stderr) writeStderr(check.stderr);
    return check.status ?? 1;
  }

  return installRootFile(
    {
      directories: [MANAGED_SETTINGS_DIR, DROP_IN_DIR],
      target: `${DROP_IN_DIR}/${env.DROP_IN_NAME ?? ""}.json`,
      content: check.stdout ?? "",
    },
    env,
    io,
  );
}

export function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: ApplyDeps = {},
): number {
  const mode = argv[0];
  if (mode === "settings") return applyManagedSettings(env, deps);
  if (mode === "drop-in") return applyDropIn(env, deps);
  resolveDeps(deps).writeStderr(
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
