import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface ResolveLycheeResult {
  readonly standards: boolean;
  readonly file: string;
  readonly notice?: string;
}

function pathExistsOrSymlink(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function resolveLycheeConfig(
  configInput: string,
  cwd: string = process.cwd(),
): ResolveLycheeResult {
  if (!configInput) {
    throw new Error("the config input is empty");
  }
  let standards = false;
  let file = configInput;
  let notice: string | undefined;
  if (configInput === "lychee.toml") {
    standards = true;
    if (!pathExistsOrSymlink(path.resolve(cwd, configInput))) {
      file = "";
      notice =
        "The repository has no lychee.toml; using standards' canonical one alone.";
    }
  }
  return { standards, file, ...(notice !== undefined ? { notice } : {}) };
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  let result: ResolveLycheeResult;
  try {
    result = resolveLycheeConfig(env.CONFIG ?? "", process.cwd());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    return 1;
  }
  if (result.notice) {
    process.stdout.write(`${result.notice}\n`);
  }
  const outputPath = env.GITHUB_OUTPUT;
  if (outputPath) {
    fs.appendFileSync(
      outputPath,
      `standards=${result.standards ? "true" : "false"}\nfile=${result.file}\n`,
    );
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main();
}
