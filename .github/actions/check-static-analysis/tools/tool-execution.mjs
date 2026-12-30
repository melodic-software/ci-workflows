import path from "node:path";

import { checkAstGrep } from "./ast-grep.mjs";
import {
  envKeyForTool,
  isForcedOn,
  isSwitchedOff,
  normalizeExplicitMode,
  readExclusions,
} from "./batch-settings.mjs";
import { checkBiome } from "./biome.mjs";
import { checkGdscript } from "./gdscript.mjs";
import { hydrateRepoSnapshot, serializeRepoSnapshot } from "./git-snapshots.mjs";
import { checkGltf } from "./gltf.mjs";
import { checkGolangci } from "./golangci.mjs";
import { checkHadolint } from "./hadolint.mjs";
import { checkJq } from "./jq.mjs";
import { checkKnip } from "./knip.mjs";
import { checkOsvScanner } from "./osv.mjs";
import { checkRuff } from "./ruff.mjs";
import { checkSqruff } from "./sqruff.mjs";
import { normalizeModeValue, strictestLimits } from "./strictest-limits.mjs";
import { checkTombi } from "./tombi.mjs";
import { checkTy } from "./ty.mjs";
import { checkYamllint } from "./yamllint.mjs";

export const ACTION_DIR = path.resolve(import.meta.dirname, "..");
const TOOL_RUNNERS = new Map([
  ["osv-scanner", checkOsvScanner],
  ["biome", checkBiome],
  ["ruff", checkRuff],
  ["knip", checkKnip],
  ["ast-grep", checkAstGrep],
  ["golangci", checkGolangci],
  ["ty", checkTy],
  ["hadolint", checkHadolint],
  ["yamllint", checkYamllint],
  ["tombi", checkTombi],
  ["gdscript", checkGdscript],
  ["sqruff", checkSqruff],
  ["jq", checkJq],
  ["gltf", checkGltf],
]);

export const COULD_NOT_COMPARE = Object.freeze([
  "Blocked: the check could not finish, so nothing was compared.",
  "Fix: correct the cause named in the error above. If it is a failed download or a missing binary, re-run the job.",
  "Not a fix: disabling the tool, or advisory mode, which fails on this error too.",
]);

export function buildExecutionErrorResult(tool, mode, error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    tool,
    ok: false,
    mode,
    skipped: false,
    blockingFindings: [],
    advisoryFindings: [],
    remedy: COULD_NOT_COMPARE,
    report: { summary: `execution error: ${message}` },
    summaryMarkdown: `### ${tool} (${mode})\n\n- **Status:** fail\n- **Error:** ${message}\n\n${COULD_NOT_COMPARE.join("\n")}\n`,
    errorMessage: message,
  };
}

export function executeBatchTool(tool, shared) {
  const runner = TOOL_RUNNERS.get(tool);
  if (!runner) throw new Error(`unsupported tool "${tool}"`);
  const autoToolCfg = shared.limitSources.head.automation.tools[tool] ?? {};
  const explicitOptionMode = shared.explicitKeys.has(`${tool}-mode`)
    ? normalizeModeValue(shared.env[`STATIC_ANALYSIS_MODE_${envKeyForTool(tool)}`])
    : undefined;
  const limitsFrom = ({ automation, ratchets }) => ({
    maxFindings: ratchets[tool]?.maxFindings,
    mode:
      normalizeExplicitMode(shared.opts.modesByTool?.[tool]) ??
      explicitOptionMode ??
      automation.tools[tool]?.mode ??
      normalizeExplicitMode(shared.opts.mode) ??
      automation.mode ??
      "auto",
  });
  const limitsOnBase = limitsFrom(shared.limitSources.base);
  const { mode, maxFindings, keptFromBase } = strictestLimits(
    limitsOnBase,
    limitsFrom(shared.limitSources.head),
  );
  const explicitIncludePlugins =
    shared.explicitKeys.has("biome-include-plugins") || shared.explicitKeys.has("include-plugins");
  const includePlugins =
    tool === "biome" && !explicitIncludePlugins && typeof autoToolCfg.includePlugins === "boolean"
      ? shared.includePlugins && autoToolCfg.includePlugins
      : shared.includePlugins;
  try {
    const exclusions = readExclusions(tool, shared.env);
    const exclusionsWith = ({ automation }) => [
      ...exclusions,
      ...(automation.tools[tool]?.exclude ?? []).filter(
        (entry) =>
          typeof entry?.glob === "string" &&
          !exclusions.some(({ glob, rule }) => glob === entry.glob && rule === entry.rule),
      ),
    ];
    const result = runner({
      rootDir: shared.rootDir,
      env: shared.env,
      mode,
      maxFindings,
      limitsOnBase,
      isOffOnBase:
        !isForcedOn(tool, shared.env, shared.explicitKeys) &&
        isSwitchedOff(shared.limitSources.base.automation.tools[tool]),
      snapshot: { ...shared.snapshot, exclusions },
      exclusionsOf: {
        base: exclusionsWith(shared.limitSources.base),
        head: exclusionsWith(shared.limitSources.head),
      },
      standardsDir: shared.standardsDir,
      includePlugins,
      actionDir: ACTION_DIR,
    });
    return result.skipped ? result : { ...result, keptFromBase };
  } catch (error) {
    if (!shared.opts.isolateErrors) throw error;
    return buildExecutionErrorResult(tool, mode, error);
  }
}

export function serializeSharedContext(shared) {
  return {
    opts: {
      mode: shared.opts.mode,
      modesByTool: shared.opts.modesByTool,
      isolateErrors: shared.opts.isolateErrors,
    },
    rootDir: shared.rootDir,
    env: { ...shared.env },
    limitSources: shared.limitSources,
    snapshot: serializeRepoSnapshot(shared.snapshot),
    standardsDir: shared.standardsDir,
    includePlugins: shared.includePlugins,
    explicitKeys: [...shared.explicitKeys],
  };
}

export function executeBatchToolFromSerialized({ tool, shared }) {
  return executeBatchTool(tool, {
    ...shared,
    snapshot: hydrateRepoSnapshot(shared.rootDir, shared.snapshot),
    explicitKeys: new Set(shared.explicitKeys),
  });
}
