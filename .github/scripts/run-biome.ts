import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { resolveBiomeInvocation } from "../actions/check-static-analysis/tools/biome.mjs";
import { JS_TS_PATTERN } from "../actions/check-static-analysis/tools/git-snapshots.mjs";

const USAGE =
  "Usage: node .github/scripts/run-biome.ts <biome command> [biome options] [-- <git pathspec>...]";

export interface BiomeRun {
  readonly rootDir: string;
  readonly standardsDir: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

export function runBiome({ rootDir, standardsDir, args, env = process.env }: BiomeRun): number {
  const separator = args.includes("--") ? args.indexOf("--") : args.length;
  const biomeArgs = args.slice(0, separator);
  if (biomeArgs.length === 0) throw new Error(USAGE);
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
    .filter((file) => JS_TS_PATTERN.test(file));
  if (files.length === 0) return 0;
  const configDir = fs.mkdtempSync(path.join(rootDir, ".sa-biome-cfg-"));
  try {
    const config = path.join(configDir, "biome.json");
    fs.writeFileSync(config, JSON.stringify({ root: false, extends: configPaths }));
    const [command = "", ...commandArgs] = cmd;
    const { status, error } = spawnSync(
      command,
      [
        ...commandArgs,
        ...biomeArgs,
        "--no-errors-on-unmatched",
        `--config-path=${config}`,
        ...files,
      ],
      { cwd: rootDir, env, stdio: "inherit" },
    );
    if (error) throw error;
    return status ?? 1;
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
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
