/**
 * Pure `automation.json` configuration types, validation error, and
 * primitive field validators. Zero Node builtins, zero I/O.
 */

import type {
  AllowedEffect,
  AuthMode,
  CapabilityTier,
  EffortLevel,
  HarnessId,
  ProviderId,
  SecretProvider,
  WorkType,
} from "./domain-values.ts";

export const DEFAULT_CONFIG_PATH = "automation.json";
export type PipelineExecutionMode = "parallel" | "sync";
export type RatchetMode = "off" | "warn" | "error";
export type StageMode =
  | "off"
  | "advisory"
  | "enforcing"
  | "deterministic"
  | "tiered"
  | "llm";

export interface Rejection {
  readonly path: string;
  readonly message: string;
  readonly code: string;
}

export class ConfigValidationError extends Error {
  readonly rejections: readonly Rejection[];

  constructor(rejections: readonly Rejection[], message?: string) {
    const summary =
      message ??
      `Automation configuration invalid (${rejections.length} rejection(s)): ${rejections.map((r) => `${r.path}: ${r.message}`).join("; ")}`;
    super(summary);
    this.name = "ConfigValidationError";
    this.rejections = rejections;
  }
}

export interface StageProfileConfig {
  readonly workType?: WorkType | undefined;
  readonly capabilityTier?: CapabilityTier | undefined;
  readonly workload?: string | undefined;
}

export interface StageExecutionConfig {
  readonly enabled?: boolean | undefined;
  readonly harness?: HarnessId | undefined;
  readonly provider?: ProviderId | string | undefined;
  readonly profile?: StageProfileConfig | undefined;
  readonly command?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly effort?: EffortLevel | undefined;
  readonly maxTurns?: number | undefined;
  readonly prompt?: string | undefined;
  readonly mode?: StageMode | undefined;
  readonly escalateOn?: readonly string[] | undefined;
  readonly skipPaths?: readonly string[] | undefined;
  readonly prePushSimplify?: boolean | undefined;
}

export interface StagePolicyEntry {
  readonly enabled: boolean;
  readonly mode?: StageMode | undefined;
  readonly escalateOn?: readonly string[] | undefined;
  readonly skipPaths?: readonly string[] | undefined;
}

export interface CapabilityGrantPolicy {
  readonly enabled?: boolean | undefined;
  readonly allowedEffects?: readonly AllowedEffect[] | undefined;
  readonly activities?:
    | Readonly<
        Record<
          string,
          {
            readonly enabled?: boolean | undefined;
            readonly effect: AllowedEffect;
          }
        >
      >
    | undefined;
}

export interface ResolvedAutomationConfig {
  readonly schemaVersion: 1;
  readonly policy: { readonly path: string };
  readonly secrets: {
    readonly provider: SecretProvider;
    readonly credentialModes: Readonly<Record<string, AuthMode>>;
    readonly command?: readonly string[] | undefined;
    readonly envMapping: Readonly<Record<string, string>>;
  };
  readonly workTracking: {
    readonly provider:
      | "github-issues"
      | "linear"
      | "jira"
      | "azure-devops"
      | "custom";
    readonly statusField: string;
    readonly project?: string | undefined;
  };
  readonly compute: {
    readonly agentRunner: string;
    readonly controlRunner: string;
    readonly tokenBrokerRunner: string;
    readonly harnessRunners: Readonly<Record<string, string>>;
  };
  readonly checks: {
    readonly languages: readonly string[];
    readonly tools: readonly string[] | Readonly<Record<string, boolean>>;
    readonly affectedTestCommand?: string | undefined;
    readonly ratchets: {
      readonly maxInlineRunLines: number;
      readonly maxInlineScriptLines: number;
      readonly maxParams: number;
      readonly bidiUnicode: RatchetMode;
      readonly bidiUnicodeExclude: readonly string[];
      readonly noDeepParentTraversal: RatchetMode;
      readonly cantFailTests: RatchetMode;
      readonly contextBudgetsKb: Readonly<Record<string, number>>;
    };
  };
  readonly execution: {
    readonly catalogRef: string;
    readonly blockedCapabilityTiers: readonly CapabilityTier[];
    readonly defaultHarness: HarnessId;
    readonly harnesses: readonly HarnessId[];
    readonly stages: Readonly<Record<string, StageExecutionConfig>>;
    readonly promptOverrides: Readonly<Record<string, string>>;
  };
  readonly stages: Readonly<Record<string, StagePolicyEntry>>;
  readonly pipeline: {
    readonly executionMode: PipelineExecutionMode;
    readonly stageOrder: readonly string[];
  };
  readonly capabilities: Readonly<Record<string, CapabilityGrantPolicy>>;
  readonly workAdmission: {
    readonly enabled: boolean;
    readonly lowWater: number;
    readonly highWater: number;
    readonly bypassTags: readonly string[];
    readonly scopeMemoryPaths: readonly string[];
  };
  readonly investigation: {
    readonly enabled: boolean;
    readonly branchPrefix: string;
  };
  readonly implementation: {
    readonly inlineRefine: { readonly enabled: boolean };
  };
  readonly simplification: {
    readonly cadence: {
      readonly kind: "commit-count" | "merge-count" | "interval-hours";
      readonly threshold: number;
    };
    readonly trigger: "pre-review" | "post-merge-count" | "post-merge-interval";
    readonly everyMerges: number;
    readonly intervalHours: number;
  };
  readonly telemetry: {
    readonly otel: boolean;
    readonly stepSummary: boolean;
    readonly sink: "step-summary" | "jsonl-artifact" | "otlp-http";
  };
  readonly dependabot: {
    readonly autoTierEnabled: boolean;
    readonly reviewOnlyDependencies: readonly string[];
    readonly protectedPathPrefixes: readonly string[];
  };
  readonly reviewers: {
    readonly trustedBots: readonly string[];
  };
  readonly extensions: Readonly<Record<string, unknown>>;
}

export function isPlainObject(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readOptBool(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): boolean | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (typeof val !== "boolean") {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: "Expected boolean",
      code: "invalid-boolean",
    });
    return undefined;
  }
  return val;
}

export function readOptStr(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): string | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: "Expected non-empty string",
      code: "invalid-string",
    });
    return undefined;
  }
  return val.trim();
}

export function readOptInt(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
  min = 0,
): number | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (typeof val !== "number" || !Number.isInteger(val) || val < min) {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: `Expected integer >= ${min}`,
      code: "invalid-integer",
    });
    return undefined;
  }
  return val;
}

export function readOptStrArr(
  obj: Readonly<Record<string, unknown>>,
  key: string,
  pathPrefix: string,
  rejections: Rejection[],
): readonly string[] | undefined {
  if (!(key in obj) || obj[key] === undefined) return undefined;
  const val = obj[key];
  if (!Array.isArray(val) || val.some((item) => typeof item !== "string")) {
    rejections.push({
      path: `${pathPrefix}.${key}`,
      message: "Expected array of strings",
      code: "invalid-string-array",
    });
    return undefined;
  }
  return val.map((s) => s.trim()).filter((s) => s.length > 0);
}

export function readOptEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  path: string,
  rejections: Rejection[],
): T | undefined {
  if (raw === undefined) return undefined;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  rejections.push({
    path,
    message: `Invalid enum value "${raw}"`,
    code: "invalid-enum",
  });
  return undefined;
}
