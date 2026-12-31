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
const PROTECTED_FOLDERS = new Set([
  ".claude/agents",
  ".claude/commands",
  ".claude/hooks",
  ".claude/output-styles",
  ".claude/routines",
  ".claude/skills",
  ".claude/workflows",
  ".idea",
  ".vscode",
]);
const PROTECTED_PATHS = [
  ...PROTECTED_FILES.keys(),
  ...PROTECTED_FOLDERS,
  ".bash_profile",
  ".bashrc",
  ".gitconfig",
  ".gitmodules",
  ".profile",
  ".ripgreprc",
  ".zprofile",
  ".zshrc",
];

const entryAt = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

function createFile(file: string, content: string): void {
  const parent = path.dirname(file);
  if (entryAt(parent) === undefined) fs.mkdirSync(parent);
  // Why: a branch can make the folder a link to a place outside the checkout.
  if (!entryAt(parent)?.isDirectory()) return;
  fs.writeFileSync(file, content, { flag: "wx" });
}

function readRegularFile(file: string): string | undefined {
  if (!entryAt(path.dirname(file))?.isDirectory() || !entryAt(file)?.isFile()) return undefined;
  return fs.readFileSync(file, "utf8");
}

// Why: a placeholder is never a folder, so files that the agent puts into a new folder stay visible to Git.
const excludeLines = (name: string) =>
  PROTECTED_FOLDERS.has(name) ? `/${name}\n!/${name}/\n` : `/${name}\n`;

function hideFromGit(checkout: string, names: readonly string[]): () => void {
  const gitDir = path.join(checkout, ".git");
  if (!entryAt(gitDir)?.isDirectory()) return () => {};
  const info = path.join(gitDir, "info");
  const exclude = path.join(info, "exclude");
  const added = `\n${names.map(excludeLines).join("")}`;
  fs.mkdirSync(info, { recursive: true });
  fs.appendFileSync(exclude, added);
  return () => {
    const text = readRegularFile(exclude);
    if (text?.includes(added))
      fs.writeFileSync(
        exclude,
        text.replace(added, () => ""),
      );
  };
}

// Why: the sandbox leaves its placeholders behind when Claude Code is killed.
function removePlaceholders(checkout: string, names: readonly string[]): void {
  for (const name of names) {
    const file = path.join(checkout, name);
    if (readRegularFile(file) === (PROTECTED_FILES.get(name) ?? "")) fs.rmSync(file);
  }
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
  const showToGit = hideFromGit(checkout, missing);
  const restore = () => {
    try {
      removePlaceholders(checkout, missing);
    } finally {
      showToGit();
    }
  };
  try {
    for (const [name, content] of PROTECTED_FILES) {
      if (missing.includes(name)) createFile(path.join(checkout, name), content);
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}
