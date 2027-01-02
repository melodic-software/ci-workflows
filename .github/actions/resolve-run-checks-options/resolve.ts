import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import workflowContracts from "../../scripts/workflow-contracts-component.cjs";
import {
  annotate,
  formatGithubOutput,
  type ResolvedRunChecks,
  reportBaseSettings,
  reportRemovedConfigs,
  reportTogglesWithoutDefault,
  reportUnexplainedSwitches,
} from "./annotations.ts";
import { isOnBaseBranch } from "./base-document.ts";
import { readCheckDefaults, togglesWithoutDefault } from "./check-defaults.ts";
import {
  createCheckDetector,
  findRemovedConfigs,
  OPTIONAL_REPO_CODE_CHECKS,
  REPO_CODE_CHECKS,
  STANDARDS_READING_CHECKS,
} from "./check-detection.ts";
import {
  type CheckMode,
  coerceExecutionMode,
  coerceString,
  extractAutomationLayer,
  extractRepositoryLayer,
  listRepositorySwitches,
  loadAutomationDocument,
  parseJsonLayer,
  type RunChecksExecutionMode,
} from "./option-coercion.ts";
import {
  deriveJobOutputs,
  messageOf,
  type ResolveRunChecksParams,
  resolveBaseSettings,
  resolveSettings,
  type SettingsFromLayer,
} from "./settings-resolution.ts";
import { settingsKeptFromBase, strictestSettings } from "./strictest-settings.ts";
import { settingsForEvent } from "./whole-repository-events.ts";

const { WORKFLOW_CONTRACTS, WORKFLOW_CONTRACTS_FILES } = workflowContracts;

export {
  type CheckMode,
  formatGithubOutput,
  OPTIONAL_REPO_CODE_CHECKS,
  REPO_CODE_CHECKS,
  type ResolvedRunChecks,
  type ResolveRunChecksParams,
  type RunChecksExecutionMode,
  STANDARDS_READING_CHECKS,
};

export function resolveRunChecks(params: ResolveRunChecksParams): ResolvedRunChecks {
  const rootDir = path.resolve(params.rootDir ?? process.cwd());
  const options = parseJsonLayer(params.optionsJson, "options-json", true);
  const configPath =
    (Object.hasOwn(options, "config-path")
      ? coerceString(options["config-path"], 'options-json "config-path"')
      : (params.configPath ?? "")
    ).trim() || "automation.json";
  const isDetectedHere = createCheckDetector(rootDir);
  const defaults = extractAutomationLayer({ checks: params.checkDefaults });
  const settingsFrom: SettingsFromLayer = (automation, isDetected = isDetectedHere) =>
    resolveSettings({ options, automation, defaults }, isDetected, params);

  const document = loadAutomationDocument(rootDir, configPath);
  const head = settingsFrom(extractRepositoryLayer(document));
  const baseRef = (params.baseRef ?? "").trim();
  const base =
    baseRef === ""
      ? undefined
      : resolveBaseSettings(rootDir, baseRef, configPath, settingsFrom, head);
  const mergedSettings = base ? strictestSettings(base.settings, head) : head;
  const settings = settingsForEvent(mergedSettings, params.eventName ?? "");
  const removedConfigs = findRemovedConfigs(rootDir, baseRef, settings, {
    ...base?.layer,
    ...options,
  });

  const executionMode = coerceExecutionMode(params.executionMode);
  const followsWorkflowContracts =
    (params.isPrivate ?? false) ||
    WORKFLOW_CONTRACTS_FILES.some(
      (file) =>
        fs.existsSync(path.join(rootDir, file)) ||
        (baseRef !== "" && isOnBaseBranch(rootDir, baseRef, file)),
    );

  return {
    outputs: {
      "enforced-policies": followsWorkflowContracts ? WORKFLOW_CONTRACTS : "",
      "config-path": configPath,
      ...settings,
      ...deriveJobOutputs(settings, executionMode),
    },
    keptFromBase: settingsKeptFromBase(mergedSettings, head),
    baseSource: base?.source ?? "",
    baseWarning: base?.warning ?? "",
    removedConfigs,
    unexplainedSwitches: listRepositorySwitches(document),
    togglesWithoutDefault: togglesWithoutDefault(params.checkDefaults),
  };
}

export function resolveRunChecksOptions(params: ResolveRunChecksParams): Record<string, string> {
  return resolveRunChecks(params).outputs;
}

function main(): void {
  const resolved = resolveRunChecks({
    rootDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    configPath: process.env.CONFIG_PATH || "automation.json",
    optionsJson: process.env.OPTIONS_JSON || "{}",
    runManagedFilesGuard: process.env.RUN_MANAGED_FILES_GUARD || "false",
    executionMode: process.env.EXECUTION_MODE || "split",
    baseRef: process.env.BASE_REF || "",
    isPrivate: process.env.IS_PRIVATE_REPOSITORY === "true",
    eventName: process.env.GITHUB_EVENT_NAME || "",
    checkDefaults: readCheckDefaults(process.env.STANDARDS_DIR ?? ""),
  });
  reportTogglesWithoutDefault(resolved.togglesWithoutDefault);
  reportBaseSettings(resolved);
  reportRemovedConfigs(resolved.removedConfigs);
  reportUnexplainedSwitches(resolved.unexplainedSwitches);
  const formatted = formatGithubOutput(resolved.outputs);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, formatted, "utf8");
  } else {
    process.stdout.write(formatted);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    annotate("error", messageOf(error));
    process.exitCode = 2;
  }
}
