import {
  execFileSync,
  type SpawnSyncReturns,
  type StdioOptions,
  spawnSync,
} from "node:child_process";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { STATIC_ANALYSIS_TOOL_REGISTRY } from "#automation-core/types";

import {
  resolveBiomeInvocation,
  withLayeredConfig,
} from "../actions/check-static-analysis/tools/biome.mjs";

const USAGE =
  "Usage: npm run biome -- <biome command> [biome options] [-- <git pathspec>...]\n" +
  "npm removes the first --, so a pathspec needs the second one.";
const RUNS_ON_EVERY_FILE = "because Biome then runs on every tracked file";
const CHECKED_FILES =
  "Biome checks only JS, TS, CSS, HTML, SVG, JSON and YAML files here, and no lockfile or Biome configuration: leave out the path of any other file.";
const OPTIONS_THAT_REPLACE_PATHS = ["--staged", "--changed"];
const EXCLUDE_PATHSPEC = /^:(?:\/*[!^]|\((?:[^)]*,)?exclude[,)])/u;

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
    `run-biome.ts did not start Biome: ${misplaced.map((arg) => JSON.stringify(arg)).join(", ")} stands before "--", where only the Biome command and its options may stand. Fix: put paths after "--", and write the value of an option as --option=value. A Biome command that takes an argument of its own, such as search, does not work here: start biome itself. Not a fix: leaving the path out, ${RUNS_ON_EVERY_FILE}.\n${USAGE}`,
  );
}

function refuseReplacedPaths(biomeArgs: readonly string[]): void {
  const option = OPTIONS_THAT_REPLACE_PATHS.find((name) => biomeArgs.includes(name));
  if (option === undefined) return;
  throw new Error(
    `run-biome.ts did not start Biome: ${option} makes Biome choose the files from Git itself and ignore every path that it is given. Fix: leave ${option} out and put the files to check after "--". "git diff --cached --name-only --diff-filter=d" lists the staged ones, and "git diff --name-only --diff-filter=d origin/main..." those that this branch changed. ${CHECKED_FILES} Not a fix: leaving ${option} out without naming files, ${RUNS_ON_EVERY_FILE}.\n${USAGE}`,
  );
}

const quoteAll = (args: readonly string[]) => args.map((arg) => JSON.stringify(arg)).join(" ");

function refuseEmptyPathspecs(pathspecs: readonly string[]): void {
  if (pathspecs.length > 0 && !pathspecs.includes("")) return;
  throw new Error(
    `run-biome.ts did not start Biome: nothing, or an empty argument, stands after "--". Fix: put the paths to check after it; if a variable or a command should have filled them in, correct that. Leave "--" out only to run on every tracked file. Not a fix: leaving it out when you mean certain files, ${RUNS_ON_EVERY_FILE}.\n${USAGE}`,
  );
}

type ListFiles = (pathspecs: readonly string[]) => readonly string[];

function chooseFiles(
  rootDir: string,
  listFiles: ListFiles,
  pathspecs: readonly string[],
): readonly string[] {
  const files = listFiles(pathspecs);
  const matchesNothing = (pathspec: string) =>
    listFiles([pathspec]).length === (EXCLUDE_PATHSPEC.test(pathspec) ? listFiles([]).length : 0);
  const unmatched = pathspecs.filter(matchesNothing);
  if (unmatched.length > 0) {
    throw new Error(
      `run-biome.ts did not start Biome: no tracked file in ${rootDir} that Biome checks matches ${quoteAll(unmatched)}. Fix: correct the path, or run "git add" on a new file first. ${CHECKED_FILES} Not a fix: leaving out every path, ${RUNS_ON_EVERY_FILE}.\n${USAGE}`,
    );
  }
  if (files.length === 0 && pathspecs.length > 0) {
    throw new Error(
      `run-biome.ts did not start Biome: ${quoteAll(pathspecs)} together select no file, because an exclude pathspec removes every file that the others select. Fix: correct or remove that exclude pathspec. Not a fix: leaving out every path, ${RUNS_ON_EVERY_FILE}.\n${USAGE}`,
    );
  }
  return files;
}

function readCheckedFiles({ stdout, stderr }: SpawnSyncReturns<string>): ReadonlySet<string> {
  const [, list] = /Files processed:\n(.*?)Files fixed:/su.exec(stdout) ?? [];
  if (list === undefined) {
    throw new Error(
      `run-biome.ts stopped: Biome did not list the files that it checks. Fix: correct the error that Biome reports below. If it reports none, its output has changed: adapt readCheckedFiles in run-biome.ts. Not a fix: leaving out every path, ${RUNS_ON_EVERY_FILE}.\n${stderr}`,
    );
  }
  return new Set([...list.matchAll(/^ {2}- (.+)$/gmu)].map(([, file = ""]) => file));
}

function refuseIgnoredFiles(
  listFiles: ListFiles,
  pathspecs: readonly string[],
  files: readonly string[],
  checked: ReadonlySet<string>,
): void {
  const chosen = new Set(files);
  const ignored = pathspecs.filter((pathspec) => {
    const selected = listFiles([pathspec]).filter((file) => chosen.has(file));
    return selected.length > 0 && !selected.some((file) => checked.has(file));
  });
  if (ignored.length === 0) return;
  throw new Error(
    `run-biome.ts stopped: Biome skips every file selected by ${quoteAll(ignored)}. Fix: leave out the path if the file is deleted, is a symbolic link, or is one that biome.jsonc leaves out on purpose. If Biome should check the file, correct "files.includes" in biome.jsonc or the .gitignore or .ignore rule that hides it. Not a fix: leaving out every path, ${RUNS_ON_EVERY_FILE}.\n${USAGE}`,
  );
}

export function runBiome({ rootDir, standardsDir, args, env = process.env }: BiomeRun): number {
  const separator = args.includes("--") ? args.indexOf("--") : args.length;
  const biomeArgs = args.slice(0, separator);
  if (biomeArgs.length === 0) throw new Error(USAGE);
  refuseReplacedPaths(biomeArgs);
  refuseMisplacedArguments(biomeArgs);
  const pathspecs = args.slice(separator + 1);
  if (separator < args.length) refuseEmptyPathspecs(pathspecs);
  const listings = new Map<string, readonly string[]>();
  const listFiles: ListFiles = (chosen) => {
    const key = chosen.join("\0");
    const listed =
      listings.get(key) ??
      execFileSync("git", ["ls-files", "-z", "--", ...chosen], {
        cwd: rootDir,
        encoding: "utf8",
        env,
      })
        .split("\0")
        .filter((file) => STATIC_ANALYSIS_TOOL_REGISTRY.biome.files.test(file));
    listings.set(key, listed);
    return listed;
  };
  const files = chooseFiles(rootDir, listFiles, pathspecs);
  if (!standardsDir.trim()) {
    throw new Error(
      "STANDARDS_DIR is empty. Fix: set STANDARDS_DIR to a checkout of melodic-software/standards. Not a fix: copying the rules into biome.jsonc.",
    );
  }
  const invocation = resolveBiomeInvocation(standardsDir, env);
  if (files.length === 0) return 0;
  return withLayeredConfig(rootDir, invocation, (configPath: string) => {
    const [command = "", ...commandArgs] = invocation.cmd;
    const startBiome = (ownArgs: readonly string[], stdio: StdioOptions) => {
      const run = spawnSync(
        command,
        [
          ...commandArgs,
          ...ownArgs,
          "--no-errors-on-unmatched",
          `--config-path=${configPath}`,
          ...files,
        ],
        { cwd: rootDir, encoding: "utf8", env, maxBuffer: Number.POSITIVE_INFINITY, stdio },
      );
      if (run.error) throw run.error;
      return run;
    };
    if (pathspecs.length > 0) {
      const listing = startBiome(["check", "--verbose", "--reporter=summary"], "pipe");
      refuseIgnoredFiles(listFiles, pathspecs, files, readCheckedFiles(listing));
    }
    return startBiome(biomeArgs, "inherit").status ?? 1;
  });
}

function findStandards(): string {
  if (process.env.STANDARDS_DIR) return path.resolve(process.env.STANDARDS_DIR);
  const ghqRoot = spawnSync("git", ["config", "--path", "--get", "ghq.root"], { encoding: "utf8" });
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
