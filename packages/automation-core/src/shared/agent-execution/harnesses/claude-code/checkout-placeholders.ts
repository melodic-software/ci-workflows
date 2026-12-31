import fs from "node:fs";
import path from "node:path";

import type { AgentInvocation } from "#shared/kernel/index.ts";

import { loadsShell } from "./tools.ts";

const EMPTY_JSON = "{}\n";

const PROTECTED_FILES = new Map([
  [".claude/launch.json", EMPTY_JSON],
  [".claude/loop.md", ""],
  [".claude/scheduled_tasks.json", EMPTY_JSON],
  [".claude/settings.json", EMPTY_JSON],
  [".claude/settings.local.json", EMPTY_JSON],
  [".mcp.json", EMPTY_JSON],
]);

// Measured with Claude Code 2.1.358. The names at the root also stand in DANGEROUS_FILES and DANGEROUS_DIRECTORIES: https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/sandbox-utils.ts
const PROTECTED_PATHS = [
  ...PROTECTED_FILES.keys(),
  ".bash_profile",
  ".bashrc",
  ".claude/agents",
  ".claude/commands",
  ".claude/hooks",
  ".claude/output-styles",
  ".claude/routines",
  ".claude/skills",
  ".claude/workflows",
  ".gitconfig",
  ".gitmodules",
  ".idea",
  ".profile",
  ".ripgreprc",
  ".vscode",
  ".zprofile",
  ".zshrc",
];

const entryAt = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

function createFile(file: string, content: string): boolean {
  const parent = path.dirname(file);
  if (entryAt(parent) === undefined) fs.mkdirSync(parent);
  // Why: a branch can make the folder a link to a place outside the checkout.
  if (!entryAt(parent)?.isDirectory()) return false;
  fs.writeFileSync(file, content, { flag: "wx" });
  return true;
}

function removeUnchangedFile(file: string, content: string): void {
  if (!entryAt(path.dirname(file))?.isDirectory() || !entryAt(file)?.isFile()) return;
  if (fs.readFileSync(file, "utf8") === content) fs.rmSync(file);
}

function hideFromGit(checkout: string, names: readonly string[]): void {
  const gitDir = path.join(checkout, ".git");
  if (names.length === 0 || !entryAt(gitDir)?.isDirectory()) return;
  const info = path.join(gitDir, "info");
  fs.mkdirSync(info, { recursive: true });
  fs.appendFileSync(path.join(info, "exclude"), `\n${names.map((name) => `/${name}\n`).join("")}`);
}

// Why: the sandbox mounts an unreadable device over each protected path that is missing. Tools that read the whole checkout then fail on those that look like files they check, and `git add` stops at the first device.
export function prepareProtectedPaths(
  invocation: AgentInvocation,
  sandboxEnabled: boolean,
  checkout: string,
): () => void {
  if (!sandboxEnabled || !loadsShell(invocation) || !entryAt(checkout)?.isDirectory()) {
    return () => {};
  }
  const missing = PROTECTED_PATHS.filter(
    (name) => entryAt(path.join(checkout, name)) === undefined,
  );
  hideFromGit(checkout, missing);
  const created = [...PROTECTED_FILES]
    .filter(([name]) => missing.includes(name))
    .map(([name, content]) => [path.join(checkout, name), content] as const)
    .filter(([file, content]) => createFile(file, content));
  return () => {
    for (const [file, content] of created) removeUnchangedFile(file, content);
  };
}
