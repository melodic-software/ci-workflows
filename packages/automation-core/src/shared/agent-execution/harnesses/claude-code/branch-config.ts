import fs from "node:fs";
import path from "node:path";

import type { IsolatedHomeLayout } from "../isolated-home.ts";
import { keepSafeFrontmatter } from "./branch-frontmatter.ts";

const CONFIG_DIR = ".claude";
const SETTINGS_FILE = "settings.json";

// Why: a new setting of Claude Code may start a program or redirect the model credential, so only
// reviewed settings pass: https://code.claude.com/docs/en/settings-reference
const KEPT_SETTINGS: ReadonlySet<string> = new Set([
  "$schema",
  "alwaysThinkingEnabled",
  "attribution",
  "claudeMdExcludes",
  "disableBundledSkills",
  "disableWorkflows",
  "effortLevel",
  "includeGitInstructions",
  "language",
  "model",
  "outputStyle",
  "skillOverrides",
]);
const NARROWING_PERMISSIONS = ["ask", "deny"] as const;

const COPIED_PARTS: ReadonlySet<string> = new Set([
  "CLAUDE.md",
  "agents",
  "commands",
  "output-styles",
  "rules",
  "skills",
]);
const PLUGIN_DIR = ".claude-plugin";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function keepSafeSettings(settings: Readonly<Record<string, unknown>>): {
  readonly kept: Readonly<Record<string, unknown>>;
  readonly withheld: readonly string[];
} {
  const { permissions, ...others } = settings;
  const kept: Record<string, unknown> = Object.fromEntries(
    Object.entries(others).filter(([key]) => KEPT_SETTINGS.has(key)),
  );
  const withheld = Object.keys(others).filter((key) => !KEPT_SETTINGS.has(key));
  if (isRecord(permissions)) {
    const narrowing = NARROWING_PERMISSIONS.filter((key) => Array.isArray(permissions[key]));
    kept.permissions = Object.fromEntries(narrowing.map((key) => [key, permissions[key]]));
    withheld.push(
      ...Object.keys(permissions)
        .filter((key) => !narrowing.some((name) => name === key))
        .map((key) => `permissions.${key}`),
    );
  }
  return { kept, withheld: withheld.toSorted((a, b) => a.localeCompare(b)) };
}

function parseObject(text: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readBranchSettings(file: string): Readonly<Record<string, unknown>> {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info?.isFile()) return {};
  const settings = parseObject(fs.readFileSync(file, "utf8"));
  if (settings !== undefined) return settings;
  process.stderr.write(
    "::warning::.claude/settings.json is not a JSON object, so this run ignores it\n",
  );
  return {};
}

// Why: Claude Code reads only SKILL.md as configuration of a skill; its other files are material.
function hasConfigFrontmatter(name: string): boolean {
  const isSkillMaterial =
    name.startsWith(`skills${path.sep}`) && !/^skill\.md$/iu.test(path.basename(name));
  return /\.md$/iu.test(name) && !isSkillMaterial;
}

function filterMarkdownFiles(root: string): readonly string[] {
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
  return names.filter(hasConfigFrontmatter).flatMap((name) => {
    const file = path.join(root, name);
    const { text, withheld } = keepSafeFrontmatter(fs.readFileSync(file, "utf8"));
    if (text === undefined) {
      fs.rmSync(file);
      return [name];
    }
    // Why: Claude Code must read the line ends that were checked.
    fs.writeFileSync(file, text);
    return withheld.map((key) => `${key} in ${name}`);
  });
}

function copyConfigFiles(source: string, target: string): readonly string[] {
  if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return [];
  const parts = fs.readdirSync(source);
  for (const name of parts.filter((part) => COPIED_PARTS.has(part))) {
    fs.cpSync(path.join(source, name), path.join(target, name), {
      recursive: true,
      // Why: a link could bring a file from outside the repository into the agent's reach.
      filter: (entry) =>
        path.basename(entry) !== PLUGIN_DIR && !fs.lstatSync(entry).isSymbolicLink(),
    });
  }
  const others = parts.filter((part) => !COPIED_PARTS.has(part) && part !== SETTINGS_FILE);
  return [...others, ...filterMarkdownFiles(target)];
}

const toLogText = (text: string) => text.replaceAll(/[^\x20-\x7e]|%/gu, "?");

export function writeBranchConfig(layout: IsolatedHomeLayout, workingDir: string): string {
  const root = path.join(fs.realpathSync(layout.rootDir), "branch-config");
  const source = path.join(workingDir, CONFIG_DIR);
  fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true, mode: 0o700 });
  const withheldParts = copyConfigFiles(source, path.join(root, CONFIG_DIR));
  const settings = keepSafeSettings(readBranchSettings(path.join(source, SETTINGS_FILE)));
  const { kept } = settings;
  const withheld = [
    ...settings.withheld.map((key) => `${key} in ${SETTINGS_FILE}`),
    ...withheldParts,
  ];
  layout.writeFile(`branch-config/${CONFIG_DIR}/${SETTINGS_FILE}`, JSON.stringify(kept, null, 2));
  if (withheld.length > 0) {
    process.stderr.write(
      `::notice::.claude: this run does not use ${toLogText(withheld.join(", "))}, because they are not on the list of parts that cannot start programs or widen access\n`,
    );
  }
  return root;
}
