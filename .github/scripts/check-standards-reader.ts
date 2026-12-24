import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import callerBreaks from "./caller-breaks.cjs";
import workflowCommands from "./workflow-commands.cjs";

const STANDARDS = "melodic-software/standards";
const PLUGINS = "melodic-software/claude-code-plugins";
const THIS_CHECK = ".github/scripts/check-standards-reader.ts";
const PACKAGE_FOLDERS = [".", "distribution"];
const MAX_BUFFER = 256 * 1024 * 1024;

interface Verdict {
  readonly blocks: boolean;
  readonly message: string;
  readonly output: string;
}

interface Sources {
  readonly root: string;
  readonly base: string;
  readonly standards: string;
  readonly plugins: string;
}

interface Reader {
  readonly file: string;
  readonly read: (file: string, ciWorkflows: string, sources: Sources) => unknown;
}

interface PolicyRunner {
  readonly readRuffVersion: (ciWorkflows: string) => string;
}

interface CallerChecks {
  readonly SHARED_CHECKS: readonly {
    readonly name: string;
    readonly findBlocking: (standards: string, caller: string) => Promise<unknown>;
  }[];
}

const READERS: readonly Reader[] = [
  { file: "docs/conventions/ecosystems/ecosystem-commands.test.mjs", read: runTest },
  { file: "components/cloud-environment/ci-workflows-files.test.mjs", read: runTest },
  { file: ".github/capabilities/ci-tools/run-policies.ts", read: readRuffVersion },
  { file: ".github/capabilities/ci-tools/check-callers.ts", read: runBiomeCheck },
];

function git(directory: string, ...args: string[]): string {
  return execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  });
}

async function withScratch<T>(use: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "standards-reader-"));
  try {
    return await use(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function runTest(file: string, ciWorkflows: string, { standards, plugins }: Sources): string {
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { error, status, stdout, stderr } = spawnSync(process.execPath, ["--test", file], {
    cwd: standards,
    encoding: "utf8",
    env: { ...env, CI_WORKFLOWS_DIR: ciWorkflows, CLAUDE_CODE_PLUGINS_DIR: plugins },
    maxBuffer: MAX_BUFFER,
  });
  if (error) throw error;
  if (status !== 0) throw new Error(`${stdout}${stderr}`);
  return stdout;
}

async function importFrom(standards: string, file: string): Promise<unknown> {
  return await import(pathToFileURL(path.join(standards, file)).href);
}

async function readRuffVersion(file: string, ciWorkflows: string, { standards }: Sources) {
  const policies = (await importFrom(standards, file)) as PolicyRunner;
  return `Ruff ${policies.readRuffVersion(ciWorkflows)}`;
}

async function runBiomeCheck(file: string, ciWorkflows: string, { standards }: Sources) {
  const { SHARED_CHECKS } = (await importFrom(standards, file)) as CallerChecks;
  const biome = SHARED_CHECKS.find(({ name }) => name === "biome");
  if (!biome) throw new Error(`${file} has no shared check named biome`);
  return await withScratch(async (caller) => {
    git(caller, "init", "--quiet");
    process.env.CI_WORKFLOWS_DIR = ciWorkflows;
    return `Biome findings in an empty repository: ${JSON.stringify(await biome.findBlocking(standards, caller))}`;
  });
}

async function runReader({ file, read }: Reader, revision: string, sources: Sources) {
  return await withScratch(async (checkout) => {
    git(sources.root, "clone", "--quiet", "--shared", "--no-checkout", "--", ".", checkout);
    git(
      checkout,
      "checkout",
      "--quiet",
      "--detach",
      git(sources.root, "rev-parse", revision).trim(),
    );
    try {
      return { passed: true, output: String(await read(file, checkout, sources)) };
    } catch (error) {
      return { passed: false, output: error instanceof Error ? error.message : String(error) };
    }
  });
}

function describeMissing({ root, base }: Sources, output: string): string[] {
  const isNamed = (file: string): boolean =>
    file !== "." &&
    !existsSync(path.join(root, file)) &&
    (output.includes(file) || isNamed(path.dirname(file)));
  return git(root, "diff", "--name-status", "--find-renames", "--diff-filter=DR", `${base}...HEAD`)
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([, file]) => file !== undefined && isNamed(file))
    .map(([, file, target]) => (target ? `${file} moved to ${target}` : `${file} is gone`));
}

async function judgeReader(reader: Reader, sources: Sources): Promise<Verdict> {
  const { file } = reader;
  const { passed, output } = await runReader(reader, "HEAD", sources);
  if (passed) {
    return { blocks: false, message: `${file} of ${STANDARDS} passes with this change.`, output };
  }
  const atBase = await runReader(reader, sources.base, sources);
  if (!atBase.passed) {
    return {
      blocks: false,
      message: `::warning title=Standards reader::${file} of ${STANDARDS} also fails without this change, so it did not check this change. Fix: if ${STANDARDS} moved or renamed that file or what it exports, correct READERS in ${THIS_CHECK}. Otherwise repair the cause that the output above names, most likely in ${STANDARDS}, then re-run this job. Not a fix: removing this step or a reader that ${STANDARDS} still runs.`,
      output,
    };
  }
  const missing = describeMissing(sources, output);
  const cause = missing.length > 0 ? missing.join(", ") : "The output above names the cause";
  return {
    blocks: true,
    message: `::error title=Standards reader::${workflowCommands.escapeData(cause)}. Rule: ${file} of ${STANDARDS} reads this repository at main, so what it reads must stay until ${STANDARDS} stops reading it. It passes without this change and fails with it; merged like this, pull requests in ${STANDARDS} would fail. Fix: keep the old file or text here, a moved file next to the new one, and merge that. Then change ${STANDARDS} to read the new one. Remove the old one last, in a later pull request. Not a fix: merging this as it is, or removing this step or that reader.`,
    output,
  };
}

export async function judgeReaders(sources: Sources): Promise<Verdict[]> {
  const verdicts: Verdict[] = [];
  for (const reader of READERS) verdicts.push(await judgeReader(reader, sources));
  return verdicts;
}

function findPluginPatterns(node: unknown): string[] {
  if (typeof node !== "object" || node === null) return [];
  const {
    repository,
    "sparse-checkout": paths,
    "sparse-checkout-cone-mode": isFolders = true,
  } = node as Record<string, unknown>;
  if (repository !== PLUGINS || typeof paths !== "string") {
    return Object.values(node).flatMap(findPluginPatterns);
  }
  const lines = paths.split("\n").filter(Boolean);
  return isFolders ? lines.map((folder) => `/${folder}/`) : lines;
}

export function clonePlugins(standards: string, scratch: string): string {
  const workflows = callerBreaks.readTree({
    directory: standards,
    revision: "HEAD",
    repository: STANDARDS,
    mentions: PLUGINS,
  });
  const patterns = [...workflows.values()].flatMap(findPluginPatterns);
  return callerBreaks.cloneCaller(PLUGINS, scratch, patterns);
}

export function installPackages(standards: string): void {
  const flags = ["--ignore-scripts", "--no-audit", "--no-fund"];
  for (const folder of PACKAGE_FOLDERS.map((name) => path.join(standards, name))) {
    if (existsSync(path.join(folder, "package.json"))) {
      execFileSync("npm", ["ci", "--prefix", folder, ...flags], { stdio: "inherit" });
    }
  }
}

async function main(standards: string, base: string): Promise<number> {
  try {
    installPackages(standards);
    return await withScratch(async (scratch) => {
      const plugins = clonePlugins(standards, scratch);
      const verdicts = await judgeReaders({ root: process.cwd(), base, standards, plugins });
      for (const { message, output } of verdicts) process.stdout.write(`${output}\n${message}\n`);
      return verdicts.some(({ blocks }) => blocks) ? 1 : 0;
    });
  } catch (error) {
    if (!(error instanceof callerBreaks.CallerReadError)) throw error;
    process.stdout.write(`::error title=Standards reader::${error.message}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [standards = "", base = ""] = process.argv.slice(2);
  process.exitCode = await main(standards, base);
}
