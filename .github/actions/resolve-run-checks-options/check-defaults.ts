import fs from "node:fs";
import path from "node:path";

import { isPlainObject } from "#automation-core/types";

import { MODES_BY_STRICTNESS } from "./strictest-settings.ts";

const DEFAULTS_FILE = path.join(import.meta.dirname, "check-defaults.json");
const OWNER_FILE = "components/check-defaults/check-defaults.json in melodic-software/standards";

export const CHECK_TOGGLES = [
  "commentLint",
  "typos",
  "gitleaks",
  "editorconfig",
  "markdown",
  "shellcheck",
  "actionlint",
  "execBit",
  "machineSpecificPaths",
  "eolRenormalize",
  "commentHygiene",
  "lycheeOffline",
  "maxFileLines",
  "policyRatchets",
  "managedFilesGuard",
  "zizmor",
  "osvScanner",
  "biome",
  "biomeIncludePlugins",
  "ruff",
  "golangci",
  "knip",
  "astGrep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
  "gdscript",
  "sqruff",
  "jq",
  "gltf",
] as const;

export const STATIC_ANALYSIS_TOOLS = [
  "osv-scanner",
  "biome",
  "ruff",
  "golangci",
  "knip",
  "ast-grep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
  "gdscript",
  "sqruff",
  "jq",
  "gltf",
] as const;

const GIT_HOOK_KEYS = ["gitHookBudgetMs", "commandTiming"];

type Section = Readonly<Record<string, unknown>>;

export interface CheckDefaults {
  readonly staticAnalysis: Section;
  readonly runChecks: Section;
}

type CheckToggle = (typeof CHECK_TOGGLES)[number];

function unknownKeys(section: Section, known: readonly string[], prefix: string): string[] {
  return Object.keys(section)
    .filter((key) => !known.includes(key))
    .map((key) => `${prefix}${key} is not a key that check-defaults.ts knows`);
}

const modeProblems = (section: Section, prefix: string): string[] =>
  MODES_BY_STRICTNESS.some((mode) => mode === section.mode)
    ? []
    : [`${prefix}mode must be ${MODES_BY_STRICTNESS.join(", ")}`];

function toolProblems(tools: unknown): string[] {
  if (!isPlainObject(tools)) return ["staticAnalysis.tools must be an object"];
  return [
    ...unknownKeys(tools, STATIC_ANALYSIS_TOOLS, "staticAnalysis.tools."),
    ...Object.entries(tools).flatMap(([tool, entry]) => {
      const prefix = `staticAnalysis.tools.${tool}.`;
      const settings = isPlainObject(entry) ? entry : {};
      return [...unknownKeys(settings, ["mode"], prefix), ...modeProblems(settings, prefix)];
    }),
  ];
}

function problemsIn(document: unknown): string[] {
  if (!isPlainObject(document)) return ["it is not a JSON object"];
  const { staticAnalysis, runChecks } = document;
  if (!isPlainObject(staticAnalysis) || !isPlainObject(runChecks)) {
    return ["staticAnalysis and runChecks must both be objects"];
  }
  return [
    ...unknownKeys(document, ["staticAnalysis", "runChecks", ...GIT_HOOK_KEYS], ""),
    ...unknownKeys(staticAnalysis, ["mode", "tools"], "staticAnalysis."),
    ...unknownKeys(runChecks, CHECK_TOGGLES, "runChecks."),
    ...modeProblems(staticAnalysis, "staticAnalysis."),
    ...(Object.hasOwn(staticAnalysis, "tools") ? toolProblems(staticAnalysis.tools) : []),
    ...Object.entries(runChecks)
      .filter(([, value]) => typeof value !== "boolean")
      .map(([key]) => `runChecks.${key} must be true or false`),
  ];
}

export function togglesWithoutDefault({ runChecks }: CheckDefaults): readonly CheckToggle[] {
  return CHECK_TOGGLES.filter((toggle) => !Object.hasOwn(runChecks, toggle));
}

export function readCheckDefaults(file = DEFAULTS_FILE): CheckDefaults {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (cause) {
    throw new Error(
      `cannot read ${file}, which says which checks run by default. Fix: run the standards sync for melodic-software/ci-workflows, which delivers it from ${OWNER_FILE}. Not a fix: default values in resolve.ts.`,
      { cause },
    );
  }
  let document: unknown;
  let problems: string[];
  try {
    document = JSON.parse(text);
    problems = problemsIn(document);
  } catch (error) {
    problems = [`it is not valid JSON: ${String(error)}`];
  }
  if (problems.length > 0) {
    throw new Error(
      `${file}: ${problems.join("; ")}. Fix: correct ${OWNER_FILE}, and run the standards sync for melodic-software/ci-workflows. If the unknown key is a new check, first merge its support, with its name in CHECK_TOGGLES, or in STATIC_ANALYSIS_TOOLS for a tool, of check-defaults.ts, into ci-workflows, then the sync. If you are removing a check, first merge the sync that drops its key, then the change to that list. Not a fix: editing the synced copy.`,
    );
  }
  return document as CheckDefaults;
}
