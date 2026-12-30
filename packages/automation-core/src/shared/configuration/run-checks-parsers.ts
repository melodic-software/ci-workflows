import type {
  RunChecksConfig,
  StaticAnalysisMode,
  StringOrStringArray,
} from "#shared/kernel/index.ts";

import { parseCheckSwitch } from "./check-off-reason.ts";
import { isTextList, rejectBlankItem, rejectRepeatedItem } from "./list-readers.ts";
import type { Rejection } from "./types.ts";
import {
  DEFAULT_THEN_APPLIES,
  type FieldReader,
  type FieldReaders,
  isPlainObject,
  parseSection,
  readBoolean,
  readCheckSwitch,
  readEnumValue,
  readOneOf,
  readWhen,
  rejectFound,
  STATIC_ANALYSIS_MODES,
  unknownKeyMessage,
} from "./validators.ts";

export const WORKFLOW_POLICY_MODES = ["advisory", "enforcing"] as const;

const MODE_SPEC = {
  allowed: STATIC_ANALYSIS_MODES,
  label: "check mode",
  notAFix: DEFAULT_THEN_APPLIES,
};

const readMode: FieldReader<StaticAnalysisMode> = (value, path, rejections) =>
  readEnumValue(value, path, MODE_SPEC, rejections);

const LINE_CAP_MODE_SPEC = {
  allowed: ["auto", "enforcing"] as const,
  label: "line cap mode",
  notAFix: "turning maxFileLines off, because the line cap blocks in every repository",
};

const readLineCapMode: FieldReader<"auto" | "enforcing"> = (value, path, rejections) =>
  readEnumValue(value, path, LINE_CAP_MODE_SPEC, rejections);

const readString = readWhen((value) => typeof value === "string", {
  expected: "text",
  fix: "write one text in quotes",
  notAFix: DEFAULT_THEN_APPLIES,
  code: "invalid-string",
});

const TEXT_OR_TEXTS = {
  expected: "one text, or a list of texts",
  fix: "write one text in quotes, or each text inside one pair of square brackets",
  notAFix: DEFAULT_THEN_APPLIES,
  code: "invalid-string-or-array",
};

const readStringOrArray: FieldReader<StringOrStringArray> = (value, path, rejections) => {
  if (typeof value === "string") return value;
  if (!isTextList(value)) return rejectFound(value, path, TEXT_OR_TEXTS, rejections);
  const isRejected =
    rejectBlankItem(value, path, rejections) || rejectRepeatedItem(value, path, rejections);
  return isRejected ? undefined : value;
};

function readToolSwitch(
  value: unknown,
  path: string,
  rejections: Rejection[],
): boolean | undefined {
  if (!isPlainObject(value)) return readCheckSwitch(value, path, rejections);
  return rejectFound(
    value,
    path,
    {
      expected: "true or false",
      fix: "write the object under this tool's name in checks.staticAnalysis.tools, and delete this setting",
      notAFix: "false without its reason",
      code: "invalid-boolean",
    },
    rejections,
  );
}

function readMaxFindings(
  value: unknown,
  path: string,
  rejections: Rejection[],
): string | undefined {
  const isCount = typeof value === "number" && Number.isInteger(value) && value >= 0;
  if (isCount) return String(value);
  if (typeof value === "string" && /^\d*$/u.test(value)) return value;
  return rejectFound(
    value,
    path,
    {
      expected: "a whole number of 0 or more",
      fix: "write the highest number of comment findings that a full run may have",
      notAFix: "raising it to pass new findings",
      code: "invalid-integer",
    },
    rejections,
  );
}

const RUN_CHECKS_READERS: FieldReaders<RunChecksConfig> = {
  typos: parseCheckSwitch,
  gitleaks: parseCheckSwitch,
  editorconfig: parseCheckSwitch,
  markdown: parseCheckSwitch,
  shellcheck: parseCheckSwitch,
  actionlint: parseCheckSwitch,
  execBit: parseCheckSwitch,
  machineSpecificPaths: parseCheckSwitch,
  eolRenormalize: parseCheckSwitch,
  commentHygiene: parseCheckSwitch,
  commentLint: parseCheckSwitch,
  lycheeOffline: parseCheckSwitch,
  policyRatchets: parseCheckSwitch,
  tsc: parseCheckSwitch,
  pyright: parseCheckSwitch,
  shfmt: parseCheckSwitch,
  psscriptanalyzer: parseCheckSwitch,
  dotnetFormat: parseCheckSwitch,
  osvScanner: readToolSwitch,
  biome: readToolSwitch,
  biomeIncludePlugins: readBoolean,
  ruff: readToolSwitch,
  golangci: readToolSwitch,
  knip: readToolSwitch,
  astGrep: readToolSwitch,
  ty: readToolSwitch,
  hadolint: readToolSwitch,
  yamllint: readToolSwitch,
  tombi: readToolSwitch,
  gdscript: readToolSwitch,
  sqruff: readToolSwitch,
  jq: readToolSwitch,
  gltf: readToolSwitch,
  maxFileLinesMode: readLineCapMode,
  policyRatchetsMode: readMode,
  osvScannerMode: readMode,
  biomeMode: readMode,
  ruffMode: readMode,
  golangciMode: readMode,
  knipMode: readMode,
  astGrepMode: readMode,
  tyMode: readMode,
  hadolintMode: readMode,
  yamllintMode: readMode,
  tombiMode: readMode,
  gdscriptMode: readMode,
  sqruffMode: readMode,
  jqMode: readMode,
  gltfMode: readMode,
  shellExtraExcludeCodes: readString,
  typosExclude: readString,
  typosPaths: readString,
  editorconfigExclude: readString,
  machineSpecificPathsExclude: readString,
  commentHygieneExclude: readString,
  lycheeOfflineExclude: readString,
  commentLintMaxFindings: readMaxFindings,
  commentLintScope: readOneOf(["diff", "repo"]),
  workflowPolicies: readOneOf(WORKFLOW_POLICY_MODES),
  markdownGlobs: readStringOrArray,
  markdownExtraGlobs: readStringOrArray,
  shellGlobs: readStringOrArray,
};

export const parseRunChecksConfig = (
  raw: unknown,
  rejections: Rejection[],
): RunChecksConfig | undefined =>
  parseSection(
    raw,
    "checks.runChecks",
    RUN_CHECKS_READERS,
    (key) => unknownKeyMessage("runChecks property", key),
    rejections,
  );
