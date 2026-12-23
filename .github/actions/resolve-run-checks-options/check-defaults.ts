import fs from "node:fs";
import path from "node:path";

import { MODES_BY_STRICTNESS } from "./strictest-settings.ts";

const DEFAULTS_FILE = path.join(import.meta.dirname, "check-defaults.json");
const OWNER_FILE =
  "components/check-defaults/check-defaults.json in melodic-software/standards";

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
  "vulture",
  "astGrep",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
] as const;

type Section = Readonly<Record<string, unknown>>;

export interface CheckDefaults {
  readonly staticAnalysis: Section;
  readonly runChecks: Section;
}

const isSection = (value: unknown): value is Section =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function keyProblems(
  section: Section,
  expected: readonly string[],
  prefix: string,
): string[] {
  return [
    ...expected
      .filter((key) => !Object.hasOwn(section, key))
      .map((key) => `${prefix}${key} is missing`),
    ...Object.keys(section)
      .filter((key) => !expected.includes(key))
      .map((key) => `${prefix}${key} is not a key that resolve.ts knows`),
  ];
}

function problemsIn(document: unknown): string[] {
  if (!isSection(document)) return ["it is not a JSON object"];
  const { staticAnalysis, runChecks } = document;
  if (!isSection(staticAnalysis) || !isSection(runChecks)) {
    return ["staticAnalysis and runChecks must both be objects"];
  }
  const isMode = MODES_BY_STRICTNESS.some(
    (mode) => mode === staticAnalysis.mode,
  );
  return [
    ...keyProblems(document, ["staticAnalysis", "runChecks"], ""),
    ...keyProblems(staticAnalysis, ["mode"], "staticAnalysis."),
    ...keyProblems(runChecks, CHECK_TOGGLES, "runChecks."),
    ...(!Object.hasOwn(staticAnalysis, "mode") || isMode
      ? []
      : [`staticAnalysis.mode must be ${MODES_BY_STRICTNESS.join(", ")}`]),
    ...Object.entries(runChecks)
      .filter(([, value]) => typeof value !== "boolean")
      .map(([key]) => `runChecks.${key} must be true or false`),
  ];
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
      `${file}: ${problems.join("; ")}. Fix: correct ${OWNER_FILE}, and run the standards sync for melodic-software/ci-workflows. If the check was added or removed there on purpose, make CHECK_TOGGLES in check-defaults.ts match. Not a fix: editing the synced copy.`,
    );
  }
  return document as CheckDefaults;
}
