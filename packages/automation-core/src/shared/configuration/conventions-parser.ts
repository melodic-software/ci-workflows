import type {
  CommentPolicyConventionsConfig,
  CommentPolicyDocScope,
  CommentPolicyLintMode,
  CommentPolicyPosture,
  ConventionsConfig,
  Rejection,
  SourceControlConventionsConfig,
} from "./types.ts";
import {
  DEFAULT_THEN_APPLIES,
  isPlainObject,
  readObject,
  readOptionalBoolean,
  readOptionalEnumValue,
  readOptionalPositiveInt,
  rejectUnknownKeys,
} from "./validators.ts";

const CONVENTIONS_KEYS = new Set([
  "standardsRepository",
  "sourceControl",
  "commentPolicy",
  "ecosystems",
]);

const SOURCE_CONTROL_KEYS = new Set([
  "subjectPattern",
  "prTitlePattern",
  "worktreeRegenerableFolders",
  "contentScanExempt",
  "workspaceEnvironmentDown",
]);

const COMMENT_POLICY_KEYS = new Set([
  "posture",
  "lint",
  "keepList",
  "classCMaxLines",
  "adrDir",
  "docScope",
  "docMaxLines",
  "allow",
  "exclude",
  "keepOpening",
]);

const COMMENT_POSTURES: readonly CommentPolicyPosture[] = [
  "explanatory",
  "necessary",
  "none",
];
const COMMENT_LINT_MODES: readonly CommentPolicyLintMode[] = [
  "off",
  "report",
  "block",
];
const COMMENT_DOC_SCOPES: readonly CommentPolicyDocScope[] = [
  "all",
  "public",
  "none",
];

function readNonEmptyString(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: "Expected non-empty string",
      code: "invalid-string",
    });
    return undefined;
  }
  return value;
}

function readUniqueStringArray(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): readonly string[] | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  const fieldPath = `${pathPrefix}.${key}`;
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    rejections.push({
      path: fieldPath,
      message: "Expected array of non-empty strings",
      code: "invalid-string-array",
    });
    return undefined;
  }
  if (new Set(value).size !== value.length) {
    rejections.push({
      path: fieldPath,
      message: "Expected array of distinct non-empty strings",
      code: "duplicate-items",
    });
    return undefined;
  }
  return Object.freeze([...value]);
}

function assignDefined<T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined,
): void {
  if (value !== undefined) target[key] = value;
}

function parseSourceControlConventions(
  raw: unknown,
  rejections: Rejection[],
): SourceControlConventionsConfig | undefined {
  if (raw === undefined) return undefined;
  const prefix = "conventions.sourceControl";
  const obj = readObject(raw, prefix, "sourceControl", rejections);
  if (obj === undefined) return undefined;
  rejectUnknownKeys(
    obj,
    SOURCE_CONTROL_KEYS,
    prefix,
    rejections,
    "sourceControl property",
  );
  const parsed: {
    subjectPattern?: string;
    prTitlePattern?: string;
    worktreeRegenerableFolders?: readonly string[];
    contentScanExempt?: readonly string[];
    workspaceEnvironmentDown?: boolean;
  } = {};
  for (const key of ["subjectPattern", "prTitlePattern"] as const) {
    assignDefined(
      parsed,
      key,
      readNonEmptyString(obj, key, prefix, rejections),
    );
  }
  for (const key of [
    "worktreeRegenerableFolders",
    "contentScanExempt",
  ] as const) {
    assignDefined(
      parsed,
      key,
      readUniqueStringArray(obj, key, prefix, rejections),
    );
  }
  assignDefined(
    parsed,
    "workspaceEnvironmentDown",
    readOptionalBoolean(obj, "workspaceEnvironmentDown", prefix, rejections),
  );
  return Object.freeze(parsed);
}

function parseCommentPolicyConventions(
  raw: unknown,
  rejections: Rejection[],
): CommentPolicyConventionsConfig | undefined {
  if (raw === undefined) return undefined;
  const prefix = "conventions.commentPolicy";
  const obj = readObject(raw, prefix, "commentPolicy", rejections);
  if (obj === undefined) return undefined;
  rejectUnknownKeys(
    obj,
    COMMENT_POLICY_KEYS,
    prefix,
    rejections,
    "commentPolicy property",
  );
  const parsed: {
    posture?: CommentPolicyPosture;
    lint?: CommentPolicyLintMode;
    keepList?: string;
    classCMaxLines?: number;
    adrDir?: string;
    docScope?: CommentPolicyDocScope;
    docMaxLines?: number;
    allow?: readonly string[];
    exclude?: readonly string[];
    keepOpening?: readonly string[];
  } = {};
  assignDefined(
    parsed,
    "posture",
    readOptionalEnumValue(
      obj.posture,
      `${prefix}.posture`,
      {
        allowed: COMMENT_POSTURES,
        label: "commentPolicy posture",
        notAFix: DEFAULT_THEN_APPLIES,
      },
      rejections,
    ),
  );
  assignDefined(
    parsed,
    "lint",
    readOptionalEnumValue(
      obj.lint,
      `${prefix}.lint`,
      {
        allowed: COMMENT_LINT_MODES,
        label: "commentPolicy lint mode",
        notAFix: DEFAULT_THEN_APPLIES,
      },
      rejections,
    ),
  );
  assignDefined(
    parsed,
    "docScope",
    readOptionalEnumValue(
      obj.docScope,
      `${prefix}.docScope`,
      {
        allowed: COMMENT_DOC_SCOPES,
        label: "commentPolicy docScope",
        notAFix: DEFAULT_THEN_APPLIES,
      },
      rejections,
    ),
  );
  for (const key of ["keepList", "adrDir"] as const) {
    assignDefined(
      parsed,
      key,
      readNonEmptyString(obj, key, prefix, rejections),
    );
  }
  for (const key of ["classCMaxLines", "docMaxLines"] as const) {
    assignDefined(
      parsed,
      key,
      readOptionalPositiveInt(obj, key, prefix, rejections, 1),
    );
  }
  for (const key of ["allow", "exclude", "keepOpening"] as const) {
    assignDefined(
      parsed,
      key,
      readUniqueStringArray(obj, key, prefix, rejections),
    );
  }
  return Object.freeze(parsed);
}

function parseEcosystemConventions(
  raw: unknown,
  rejections: Rejection[],
): Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined {
  if (raw === undefined) return undefined;
  const obj = readObject(
    raw,
    "conventions.ecosystems",
    "ecosystems",
    rejections,
  );
  if (obj === undefined) return undefined;
  const parsed: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [ecosystem, entry] of Object.entries(obj)) {
    if (!isPlainObject(entry)) {
      rejections.push({
        path: `conventions.ecosystems.${ecosystem}`,
        message: `Expected conventions.ecosystems.${ecosystem} to be an object`,
        code: "invalid-object",
      });
      continue;
    }
    parsed[ecosystem] = Object.freeze({ ...entry });
  }
  return Object.freeze(parsed);
}

/** Parse optional top-level `conventions` configuration without fabricating absent defaults. */
export function parseConventionsConfig(
  raw: unknown,
  rejections: Rejection[],
): ConventionsConfig | undefined {
  if (raw === undefined) return undefined;
  const obj = readObject(raw, "conventions", "conventions", rejections);
  if (obj === undefined) return undefined;
  rejectUnknownKeys(
    obj,
    CONVENTIONS_KEYS,
    "conventions",
    rejections,
    "conventions property",
  );
  const parsed: {
    standardsRepository?: string;
    sourceControl?: SourceControlConventionsConfig;
    commentPolicy?: CommentPolicyConventionsConfig;
    ecosystems?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  } = {};
  assignDefined(
    parsed,
    "standardsRepository",
    readNonEmptyString(obj, "standardsRepository", "conventions", rejections),
  );
  assignDefined(
    parsed,
    "sourceControl",
    parseSourceControlConventions(obj.sourceControl, rejections),
  );
  assignDefined(
    parsed,
    "commentPolicy",
    parseCommentPolicyConventions(obj.commentPolicy, rejections),
  );
  assignDefined(
    parsed,
    "ecosystems",
    parseEcosystemConventions(obj.ecosystems, rejections),
  );
  return Object.freeze(parsed);
}
