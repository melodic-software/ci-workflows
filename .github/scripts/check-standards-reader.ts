import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import callerBreaks from "./caller-breaks.cjs";
import workflowCommands from "./workflow-commands.cjs";

const STANDARDS = "melodic-software/standards";
const PLUGINS = "melodic-software/claude-code-plugins";
const READER = "docs/conventions/ecosystems/ecosystem-commands.test.mjs";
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

function git(directory: string, ...args: string[]): string {
  return execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
  });
}

function runReader(ciWorkflows: string, { standards, plugins }: Sources) {
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const { error, status, stdout, stderr } = spawnSync(process.execPath, ["--test", READER], {
    cwd: standards,
    encoding: "utf8",
    env: { ...env, CI_WORKFLOWS_DIR: ciWorkflows, CLAUDE_CODE_PLUGINS_DIR: plugins },
    maxBuffer: MAX_BUFFER,
  });
  if (error) throw error;
  return { passed: status === 0, output: `${stdout}${stderr}` };
}

function runReaderAtBase(sources: Sources) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "standards-reader-"));
  try {
    const archive = path.join(scratch, "base.tar");
    const checkout = path.join(scratch, "ci-workflows");
    mkdirSync(checkout);
    git(sources.root, "archive", `--output=${archive}`, sources.base);
    execFileSync("tar", ["-xf", archive, "-C", checkout]);
    return runReader(checkout, sources);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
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

export function judgeReader(sources: Sources): Verdict {
  const { passed, output } = runReader(sources.root, sources);
  if (passed) {
    return { blocks: false, message: `${READER} of ${STANDARDS} passes with this change.`, output };
  }
  if (!runReaderAtBase(sources).passed) {
    return {
      blocks: false,
      message: `::warning title=Standards reader::${READER} of ${STANDARDS} also fails without this change, so it did not check this change. Fix: repair the cause that the output above names, most likely in ${STANDARDS}, then re-run this job. Not a fix: removing this step or that test.`,
      output,
    };
  }
  const missing = describeMissing(sources, output);
  const cause = missing.length > 0 ? missing.join(", ") : "The output above names the cause";
  return {
    blocks: true,
    message: `::error title=Standards reader::${workflowCommands.escapeData(cause)}. Rule: ${READER} of ${STANDARDS} reads this repository at main, so what it reads must stay until standards stops reading it. It passes without this change and fails with it; merged like this, every pull request in standards would fail. Fix: keep the old file or text here next to the new one, and merge that. Then change docs/conventions/ecosystems in standards to the new one. Remove the old one last, in a later pull request. Not a fix: merging this as it is, or removing this step or that test.`,
    output,
  };
}

function findPluginFolders(node: unknown): string[] {
  if (typeof node !== "object" || node === null) return [];
  const { repository, "sparse-checkout": folders } = node as Record<string, unknown>;
  return repository === PLUGINS && typeof folders === "string"
    ? folders.split("\n").filter(Boolean)
    : Object.values(node).flatMap(findPluginFolders);
}

function clonePlugins(standards: string, scratch: string): string {
  const workflows = callerBreaks.readTree({
    directory: standards,
    revision: "HEAD",
    repository: STANDARDS,
    mentions: PLUGINS,
  });
  const folders = [...workflows.values()].flatMap(findPluginFolders);
  return callerBreaks.cloneCaller(PLUGINS, scratch, folders);
}

function main(standards: string, base: string): number {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "claude-code-plugins-"));
  try {
    const plugins = clonePlugins(standards, scratch);
    const { blocks, message, output } = judgeReader({
      root: process.cwd(),
      base,
      standards,
      plugins,
    });
    process.stdout.write(`${output}\n${message}\n`);
    return blocks ? 1 : 0;
  } catch (error) {
    if (!(error instanceof callerBreaks.CallerReadError)) throw error;
    process.stdout.write(`::error title=Standards reader::${error.message}\n`);
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [standards = "", base = ""] = process.argv.slice(2);
  process.exitCode = main(standards, base);
}
