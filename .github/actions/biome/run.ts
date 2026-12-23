import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface BiomeRunOptions {
  readonly config: string;
  readonly version: string;
  readonly paths?: string;
  readonly cwd?: string;
  readonly spawn?: typeof spawnSync;
  readonly writeOut?: (chunk: string) => void;
  readonly writeErr?: (chunk: string) => void;
}

export function splitWhitespacePaths(raw: string | undefined): string[] {
  const trimmed = (raw ?? "").trim();
  return trimmed.length > 0 ? trimmed.split(/\s+/u) : [];
}

export function runBiome(options: BiomeRunOptions): number {
  const writeOut =
    options.writeOut ?? ((chunk: string) => process.stdout.write(chunk));
  const writeErr =
    options.writeErr ?? ((chunk: string) => process.stderr.write(chunk));
  const spawn = options.spawn ?? spawnSync;
  const cwd = options.cwd ?? process.cwd();

  const resolvedConfig = path.resolve(cwd, options.config);
  if (!fs.existsSync(resolvedConfig) || !fs.statSync(resolvedConfig).isFile()) {
    writeOut(
      `::error::biome: config file not found: ${options.config}. Fix: correct the config path that the calling workflow passes to this step, or commit the file there. Not a fix: an empty file at that path.\n`,
    );
    return 2;
  }

  const paths = splitWhitespacePaths(options.paths);
  const args = [
    "--yes",
    `@biomejs/biome@${options.version}`,
    "ci",
    `--config-path=${options.config}`,
    "--error-on-warnings",
    "--reporter=github",
    ...paths,
  ];
  const result = spawn("npx", args, { cwd, stdio: "inherit" });
  if (result.error) {
    writeErr(`biome: failed to execute npx: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const config = process.env.CONFIG ?? "";
  const version = process.env.VERSION ?? "";
  if (config.length === 0 || version.length === 0) {
    process.stderr.write(
      "biome: CONFIG and VERSION environment variables are required.\n",
    );
    process.exitCode = 2;
  } else {
    process.exitCode = runBiome({
      config,
      version,
      paths: process.env.PATHS ?? "",
    });
  }
}
