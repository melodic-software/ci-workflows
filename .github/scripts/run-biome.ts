import { execFileSync, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  BIOME_PATTERN,
  resolveBiomeInvocation,
  withLayeredConfig,
} from "../actions/check-static-analysis/tools/biome.mjs";

const USAGE =
  "Usage: npm run biome -- <biome command> [biome options] [-- <git pathspec>...]\n" +
  "npm removes the first --, so a pathspec needs the second one.";

export interface BiomeRun {
  readonly rootDir: string;
  readonly standardsDir: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

function refuseMisplacedArguments(biomeArgs: readonly string[]): void {
  const misplaced = biomeArgs.filter((arg) => !arg.startsWith("-")).slice(1);
  if (misplaced.length === 0) return;
  throw new Error(
    `run-biome.ts did not start Biome: ${misplaced.map((arg) => JSON.stringify(arg)).join(", ")} stands before "--", where only the Biome command and its options may stand. Fix: put paths after "--", and write the value of an option as --option=value. A Biome command that takes an argument of its own, such as search, does not work here: start biome itself. Not a fix: leaving the path out, because Biome then runs on every tracked file.\n${USAGE}`,
  );
}

export function runBiome({ rootDir, standardsDir, args, env = process.env }: BiomeRun): number {
  const separator = args.includes("--") ? args.indexOf("--") : args.length;
  const biomeArgs = args.slice(0, separator);
  if (biomeArgs.length === 0) throw new Error(USAGE);
  refuseMisplacedArguments(biomeArgs);
  const { cmd, configPaths } = resolveBiomeInvocation(rootDir, standardsDir, env);
  if (!configPaths.some((file) => file.startsWith(standardsDir + path.sep))) {
    throw new Error(
      `${standardsDir} holds no Biome rules. Fix: set STANDARDS_DIR to a checkout of melodic-software/standards. Not a fix: copying the rules into biome.json.`,
    );
  }
  const files = execFileSync("git", ["ls-files", "-z", ...args.slice(separator)], {
    cwd: rootDir,
    encoding: "utf8",
    env,
  })
    .split("\0")
    .filter((file) => BIOME_PATTERN.test(file));
  if (files.length === 0) return 0;
  return withLayeredConfig(rootDir, configPaths, (configPath) => {
    const [command = "", ...commandArgs] = cmd;
    const { status, error } = spawnSync(
      command,
      [
        ...commandArgs,
        ...biomeArgs,
        "--no-errors-on-unmatched",
        `--config-path=${configPath}`,
        ...files,
      ],
      { cwd: rootDir, env, stdio: "inherit" },
    );
    if (error) throw error;
    return status ?? 1;
  });
}

function findStandards(): string {
  if (process.env.STANDARDS_DIR) return path.resolve(process.env.STANDARDS_DIR);
  const ghqRoot = spawnSync("git", ["config", "--path", "--get", "ghq.root"], {
    encoding: "utf8",
  });
  const root = ghqRoot.stdout.trim() || path.join(os.homedir(), "ghq");
  return path.join(root, "github.com", "melodic-software", "standards");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runBiome({
    rootDir: process.cwd(),
    standardsDir: findStandards(),
    args: process.argv.slice(2),
  });
}
