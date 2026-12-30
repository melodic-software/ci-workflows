import fs from "node:fs";
import path from "node:path";

import type { IsolatedHomeLayout } from "../isolated-home.ts";

const CONFIG_DIR = ".claude";
const SETTINGS_FILE = "settings.json";
const LOCAL_SETTINGS_FILE = "settings.local.json";

// Each can start a program outside the sandbox or send the model credential elsewhere:
// https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder
const WITHHELD_SETTINGS: ReadonlySet<string> = new Set([
  "enabledPlugins",
  "env",
  "extraKnownMarketplaces",
  "fileSuggestion",
  "hooks",
  "sandbox",
  "statusLine",
  "subagentStatusLine",
]);
const PROGRAM_SETTING = /(?:Command|Commands|Export|Helper|Refresh)$/u;
const NARROWING_PERMISSIONS = ["ask", "deny"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function keepSafeSettings(settings: Readonly<Record<string, unknown>>): {
  readonly kept: Readonly<Record<string, unknown>>;
  readonly withheld: readonly string[];
} {
  const { permissions, ...others } = settings;
  const isWithheld = (key: string) => WITHHELD_SETTINGS.has(key) || PROGRAM_SETTING.test(key);
  const kept: Record<string, unknown> = Object.fromEntries(
    Object.entries(others).filter(([key]) => !isWithheld(key)),
  );
  const withheld = Object.keys(others).filter(isWithheld);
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

function copyConfigFiles(source: string, target: string): void {
  if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) return;
  const settings = [SETTINGS_FILE, LOCAL_SETTINGS_FILE].map((name) => path.join(source, name));
  fs.cpSync(source, target, {
    recursive: true,
    // Why: a link could bring a file from outside the repository into the agent's reach.
    filter: (entry) => !settings.includes(entry) && !fs.lstatSync(entry).isSymbolicLink(),
  });
}

/** Copies the branch's `.claude` folder, without the settings that could reach the credential. */
export function writeBranchConfig(layout: IsolatedHomeLayout, workingDir: string): string {
  const root = path.join(fs.realpathSync(layout.rootDir), "branch-config");
  const source = path.join(workingDir, CONFIG_DIR);
  fs.mkdirSync(path.join(root, CONFIG_DIR), { recursive: true, mode: 0o700 });
  copyConfigFiles(source, path.join(root, CONFIG_DIR));
  const { kept, withheld } = keepSafeSettings(readBranchSettings(path.join(source, SETTINGS_FILE)));
  layout.writeFile(`branch-config/${CONFIG_DIR}/${SETTINGS_FILE}`, JSON.stringify(kept, null, 2));
  if (withheld.length > 0) {
    process.stderr.write(
      `::notice::.claude/settings.json: this run does not use ${withheld.join(", ")}, because they could start programs or reach the model credential\n`,
    );
  }
  return root;
}
