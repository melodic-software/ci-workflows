import { WORKFLOW_POLICY_MODES } from "#automation-core/config";
import type { StaticAnalysisExclusion } from "#automation-core/types";

export type Settings = Readonly<Record<string, string>>;

type Merge = (base: Settings, head: Settings, key: string) => string;

interface MergeRule {
  readonly within: string;
  readonly merge: Merge;
}

export const MODES_BY_STRICTNESS = ["advisory", "auto", "enforcing"] as const;

const SCHEMA_KEY = "check-jsonschema-builtin-schema";
const COMMENT_SCOPE_KEY = "comment-lint-scope";
const EXCLUSION_ENTRY = /^(?:[!#]|:[!^]|:\([^)]*\bexclude\b)/u;
const ADDED_PATH_ENTRY =
  /^(?:(?![-#:])|:\((?:glob|icase|literal|top)(?:,(?:glob|icase|literal|top))*\))[^!]+$/u;
const EXCLUDED_TREE = /^(:\(exclude\)[^*?[\\]+?)(?:\/(?:\*\*)?)?$/u;

const settingOf = (settings: Settings, key: string): string => settings[key] ?? "";

export function listEntries(value: string, separator = " "): string[] {
  return value
    .split(separator === " " ? /\s+/u : separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

const keepBase: Merge = (base, _head, key) => settingOf(base, key);

const onInEither: Merge = (base, head, key) =>
  String([settingOf(base, key), settingOf(head, key)].includes("true"));

const strictestOf =
  (loosestFirst: readonly string[]): Merge =>
  (base, head, key) =>
    loosestFirst.findLast((value) => value === base[key] || value === head[key]) ??
    settingOf(base, key);

const strictestMode = strictestOf(MODES_BY_STRICTNESS);

const lowestCeiling: Merge = (base, head, key) => {
  const ceilings = [settingOf(base, key), settingOf(head, key)];
  if (settingOf(base, COMMENT_SCOPE_KEY) === "repo") {
    if (settingOf(head, COMMENT_SCOPE_KEY) !== "repo") {
      return settingOf(base, key);
    }
    if (ceilings.includes("")) return "";
  }
  const limits = ceilings.filter((ceiling) => ceiling !== "").map(Number);
  return limits.length === 0 ? "" : String(Math.min(...limits));
};

const isSameEntry = (entry: string, baseEntry: string): boolean => entry === baseEntry;

function excludesNoMoreThan(entry: string, baseEntry: string): boolean {
  if (isSameEntry(entry, baseEntry)) return true;
  const tree = EXCLUDED_TREE.exec(baseEntry)?.[1];
  return tree !== undefined && entry.startsWith(`${tree}/`) && !entry.split("/").includes("..");
}

const exclusionsWithinBase =
  (separator: string, isWithin = isSameEntry): Merge =>
  (base, head, key) => {
    const inBase = listEntries(settingOf(base, key), separator);
    return listEntries(settingOf(head, key), separator)
      .filter((entry) => inBase.some((baseEntry) => isWithin(entry, baseEntry)))
      .join(separator);
  };

export const writeExclusions = (exclusions: readonly StaticAnalysisExclusion[]): string =>
  exclusions.length === 0 ? "" : JSON.stringify(exclusions);

const readExclusions = (value: string): StaticAnalysisExclusion[] =>
  value === "" ? [] : (JSON.parse(value) as StaticAnalysisExclusion[]);

export const exclusionsOfWholeFiles = (value: string): string =>
  writeExclusions(readExclusions(value).filter(({ rule }) => rule === undefined));

const staticAnalysisExclusionsWithinBase: Merge = (base, head, key) => {
  const inBase = readExclusions(settingOf(base, key));
  return writeExclusions(
    readExclusions(settingOf(head, key)).filter(({ glob, rule }) =>
      inBase.some(
        (entry) => entry.glob === glob && (entry.rule === undefined || entry.rule === rule),
      ),
    ),
  );
};

const isReinclusion = (entry: string): boolean => entry.startsWith("!");

const globExclusionsWithinBase: Merge = (base, head, key) => {
  const inBase = listEntries(settingOf(base, key));
  const inHead = listEntries(settingOf(head, key));
  return [
    ...inBase.filter((entry) => isReinclusion(entry) || inHead.includes(entry)),
    ...inHead.filter((entry) => isReinclusion(entry) && !inBase.includes(entry)),
  ].join(" ");
};

const pathsInEither =
  (separator: string): Merge =>
  (base, head, key) => {
    const inBase = listEntries(settingOf(base, key), separator);
    const inHead = listEntries(settingOf(head, key), separator);
    return [
      ...inBase.filter((entry) => !EXCLUSION_ENTRY.test(entry) || inHead.includes(entry)),
      ...inHead.filter((entry) => ADDED_PATH_ENTRY.test(entry) && !inBase.includes(entry)),
    ].join(separator);
  };

const filesOfOneSchema: Merge = (base, head, key) =>
  settingOf(base, SCHEMA_KEY) === settingOf(head, SCHEMA_KEY)
    ? pathsInEither(" ")(base, head, key)
    : settingOf(base, key);

export const MERGE_RULES: Readonly<Record<string, MergeRule>> = {
  "biome-include-plugins": { within: "biome", merge: onInEither },
  "markdown-globs": { within: "markdown", merge: pathsInEither(" ") },
  "markdown-extra-globs": { within: "markdown", merge: pathsInEither(" ") },
  "shell-globs": { within: "shell-globs", merge: pathsInEither("\n") },
  "shell-extra-exclude-codes": {
    within: "shell-globs",
    merge: exclusionsWithinBase(","),
  },
  "typos-exclude": { within: "typos", merge: globExclusionsWithinBase },
  "typos-paths": { within: "typos", merge: pathsInEither(" ") },
  "editorconfig-exclude": {
    within: "editorconfig",
    merge: exclusionsWithinBase(" "),
  },
  "machine-specific-paths-exclude": {
    within: "machine-specific-paths",
    merge: exclusionsWithinBase(" ", excludesNoMoreThan),
  },
  "comment-hygiene-exclude": {
    within: "comment-hygiene",
    merge: exclusionsWithinBase(" ", excludesNoMoreThan),
  },
  "lychee-offline-exclude": {
    within: "lychee-offline",
    merge: exclusionsWithinBase(" "),
  },
  [COMMENT_SCOPE_KEY]: { within: "comment-lint", merge: keepBase },
  "comment-lint-max-findings": { within: "comment-lint", merge: lowestCeiling },
  "check-jsonschema-files": {
    within: "check-jsonschema",
    merge: filesOfOneSchema,
  },
  [SCHEMA_KEY]: { within: "check-jsonschema", merge: keepBase },
  "managed-files-guard-standards-ref": {
    within: "managed-files-guard",
    merge: keepBase,
  },
  "zizmor-paths": { within: "zizmor", merge: keepBase },
  "zizmor-fail-on-severity": {
    within: "zizmor",
    merge: strictestOf(["never", "high", "medium", "low"]),
  },
  "zizmor-require-lockfile": {
    within: "zizmor",
    merge: strictestOf(["false", "when-eligible", "true"]),
  },
  "workflow-policies": {
    within: "zizmor",
    merge: strictestOf(WORKFLOW_POLICY_MODES),
  },
  traceparent: { within: "traceparent", merge: keepBase },
};

function mergeRule(key: string, headValue: string): MergeRule {
  if (Object.hasOwn(MERGE_RULES, key)) return MERGE_RULES[key] as MergeRule;
  if (key.endsWith("-mode")) {
    return { within: key.slice(0, -"-mode".length), merge: strictestMode };
  }
  if (key.endsWith("-exclude")) {
    return {
      within: key.slice(0, -"-exclude".length),
      merge: staticAnalysisExclusionsWithinBase,
    };
  }
  if (headValue === "true" || headValue === "false") {
    return { within: key, merge: onInEither };
  }
  throw new Error(
    `setting "${key}" has no merge rule. Fix: add one to MERGE_RULES in strictest-settings.ts that keeps the stricter of the base and head values. Not a fix: a rule that returns the head value.`,
  );
}

export function strictestSettings(base: Settings, head: Settings): Settings {
  return Object.fromEntries(
    Object.entries(head).map(([key, headValue]) => {
      const { within, merge } = mergeRule(key, headValue);
      const absentFromBase = ["", "false"].includes(settingOf(base, within));
      return [key, absentFromBase ? headValue : merge(base, head, key)];
    }),
  );
}

const canonical = (value: string): string =>
  value
    .split(/[\s,]+/u)
    .sort()
    .join(" ");

const quoted = (value: string): string => (value.startsWith("[") ? value : JSON.stringify(value));

export function settingsKeptFromBase(effective: Settings, head: Settings): string[] {
  return Object.keys(effective)
    .filter((key) => canonical(settingOf(effective, key)) !== canonical(settingOf(head, key)))
    .map(
      (key) =>
        `${key} is ${quoted(settingOf(effective, key))}, not ${quoted(settingOf(head, key))}`,
    );
}
