/**
 * Policy-ratchet settings: the caller override shape, the resolved shape, and the
 * merge onto `DEFAULT_RATCHETS`. Zero filesystem, process, or network imports.
 */

import type {
  ExactContextBudget,
  ResolvedAutomationConfig,
} from "#shared/kernel/index.ts";

import { DEFAULT_RATCHETS } from "./ratchet-scanners.ts";

export interface PolicyRatchetConfigInput {
  readonly mode?: "auto" | "enforcing" | "advisory" | undefined;
  readonly maxInlineRunLines?: number;
  readonly maxInlineScriptLines?: number;
  readonly maxParams?: number;
  readonly bidiUnicode?: "off" | "warn" | "error";
  readonly bidiUnicodeExclude?: readonly string[];
  readonly noDeepParentTraversal?: "off" | "warn" | "error";
  readonly cantFailTests?: "off" | "warn" | "error";
  readonly banEnvScripts?: "off" | "warn" | "error";
  readonly maxIfOperators?: number;
  readonly banIfFormatPacking?: "off" | "warn" | "error";
  readonly maxWorkflowInputs?: number;
  readonly maxWorkflowInputsByFile?: Readonly<Record<string, number>>;
  readonly maxActionInputs?: number;
  readonly zeroWorkflowComments?: "off" | "warn" | "error";
  readonly maxWorkflowLines?: number;
  readonly requireJobTimeout?: "off" | "warn" | "error";
  readonly requireShaPins?: "off" | "warn" | "error";
  readonly requireShaPinsStrict?: boolean;
  readonly banLegacyGithubJs?: "off" | "warn" | "error";
  readonly contextBudgetsKb?: Readonly<Record<string, number>>;
  readonly contextBudgets?: Readonly<Record<string, ExactContextBudget>>;
}

export interface ResolvedPolicyRatchetSettings {
  readonly mode?: "auto" | "enforcing" | "advisory" | undefined;
  readonly maxInlineRunLines: number;
  readonly maxInlineScriptLines: number;
  readonly maxParams: number;
  readonly bidiUnicode: "off" | "warn" | "error";
  readonly bidiUnicodeExclude: readonly string[];
  readonly noDeepParentTraversal: "off" | "warn" | "error";
  readonly cantFailTests: "off" | "warn" | "error";
  readonly banEnvScripts: "off" | "warn" | "error";
  readonly maxIfOperators: number;
  readonly banIfFormatPacking: "off" | "warn" | "error";
  readonly maxWorkflowInputs: number;
  readonly maxWorkflowInputsByFile: Readonly<Record<string, number>>;
  readonly maxActionInputs: number;
  readonly zeroWorkflowComments: "off" | "warn" | "error";
  readonly maxWorkflowLines: number;
  readonly requireJobTimeout: "off" | "warn" | "error";
  readonly requireShaPins: "off" | "warn" | "error";
  readonly requireShaPinsStrict: boolean;
  readonly banLegacyGithubJs: "off" | "warn" | "error";
  readonly contextBudgetsKb: Readonly<Record<string, number>>;
  readonly contextBudgets: Readonly<Record<string, ExactContextBudget>>;
}

export type PolicyRatchetOverrides =
  | Partial<ResolvedAutomationConfig["checks"]["ratchets"]>
  | PolicyRatchetConfigInput;

/** Merge optional caller policy-ratchet overrides onto `DEFAULT_RATCHETS`. */
export function resolvePolicyRatchetSettings(
  overrides: PolicyRatchetOverrides | undefined,
): ResolvedPolicyRatchetSettings {
  return {
    ...(overrides?.mode === undefined ? {} : { mode: overrides.mode }),
    maxInlineRunLines:
      overrides?.maxInlineRunLines ?? DEFAULT_RATCHETS.maxInlineRunLines,
    maxInlineScriptLines:
      overrides?.maxInlineScriptLines ?? DEFAULT_RATCHETS.maxInlineScriptLines,
    maxParams: overrides?.maxParams ?? DEFAULT_RATCHETS.maxParams,
    bidiUnicode: overrides?.bidiUnicode ?? DEFAULT_RATCHETS.bidiUnicode,
    bidiUnicodeExclude:
      overrides?.bidiUnicodeExclude ?? DEFAULT_RATCHETS.bidiUnicodeExclude,
    noDeepParentTraversal:
      overrides?.noDeepParentTraversal ??
      DEFAULT_RATCHETS.noDeepParentTraversal,
    cantFailTests: overrides?.cantFailTests ?? DEFAULT_RATCHETS.cantFailTests,
    banEnvScripts: overrides?.banEnvScripts ?? DEFAULT_RATCHETS.banEnvScripts,
    maxIfOperators:
      overrides?.maxIfOperators ?? DEFAULT_RATCHETS.maxIfOperators,
    banIfFormatPacking:
      overrides?.banIfFormatPacking ?? DEFAULT_RATCHETS.banIfFormatPacking,
    maxWorkflowInputs:
      overrides?.maxWorkflowInputs ?? DEFAULT_RATCHETS.maxWorkflowInputs,
    maxWorkflowInputsByFile:
      overrides?.maxWorkflowInputsByFile ??
      DEFAULT_RATCHETS.maxWorkflowInputsByFile,
    maxActionInputs:
      overrides?.maxActionInputs ?? DEFAULT_RATCHETS.maxActionInputs,
    zeroWorkflowComments:
      overrides?.zeroWorkflowComments ?? DEFAULT_RATCHETS.zeroWorkflowComments,
    maxWorkflowLines:
      overrides?.maxWorkflowLines ?? DEFAULT_RATCHETS.maxWorkflowLines,
    requireJobTimeout:
      overrides?.requireJobTimeout ?? DEFAULT_RATCHETS.requireJobTimeout,
    requireShaPins:
      overrides?.requireShaPins ?? DEFAULT_RATCHETS.requireShaPins,
    requireShaPinsStrict:
      overrides?.requireShaPinsStrict ?? DEFAULT_RATCHETS.requireShaPinsStrict,
    banLegacyGithubJs:
      overrides?.banLegacyGithubJs ?? DEFAULT_RATCHETS.banLegacyGithubJs,
    contextBudgetsKb:
      overrides?.contextBudgetsKb ?? DEFAULT_RATCHETS.contextBudgetsKb,
    contextBudgets:
      overrides?.contextBudgets ?? DEFAULT_RATCHETS.contextBudgets,
  };
}
