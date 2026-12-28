import process from "node:process";

import workflowCommands from "../../scripts/workflow-commands.cjs";
import type { RemovedConfig } from "./check-detection.ts";
import { describeUnexplainedSwitches } from "./unexplained-switches.ts";

export interface ResolvedRunChecks {
  readonly outputs: Record<string, string>;
  readonly keptFromBase: readonly string[];
  readonly baseSource: string;
  readonly baseWarning: string;
  readonly removedConfigs: readonly RemovedConfig[];
  readonly unexplainedSwitches: readonly string[];
  readonly togglesWithoutDefault: readonly string[];
}

export function formatGithubOutput(outputs: Readonly<Record<string, string>>): string {
  const chunks: string[] = [];
  for (const [key, value] of Object.entries(outputs)) {
    if (value.includes("\n") || value.includes("\r")) {
      let delimiter = "RUN_CHECKS_EOF";
      let suffix = 0;
      while (value.includes(delimiter)) {
        suffix += 1;
        delimiter = `RUN_CHECKS_EOF_${String(suffix)}`;
      }
      chunks.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
    } else {
      chunks.push(`${key}=${value}\n`);
    }
  }
  return chunks.join("");
}

export function annotate(level: "notice" | "warning" | "error", text: string): void {
  process.stderr.write(
    `::${level}::resolve-run-checks-options: ${workflowCommands.escapeData(text)}\n`,
  );
}

export function reportTogglesWithoutDefault(toggles: readonly string[]): void {
  if (toggles.length === 0) return;
  annotate(
    "warning",
    `check-defaults.json has no default for ${toggles.join(", ")}, so each is off unless a repository switches it on. Fix: if the check is new, add the key to components/check-defaults/check-defaults.json in melodic-software/standards and merge the standards sync; if the check was removed there, remove its support and its name in CHECK_TOGGLES of check-defaults.ts. Not a fix: editing the synced copy.`,
  );
}

export function reportBaseSettings(resolved: ResolvedRunChecks): void {
  if (resolved.baseWarning !== "") annotate("warning", resolved.baseWarning);
  if (resolved.keptFromBase.length === 0) return;
  annotate(
    "notice",
    `this change loosens or replaces check settings from ${resolved.baseSource}. Until it merges, these apply: ${resolved.keptFromBase.join("; ")}. Fix: correct what those checks report. If you mean to change a setting, merge that edit on its own first, keeping any old exclusion beside the new one (for a moved file, add the new exclusion first, then move the file, then remove the old one). Not a fix: setting the same options in the caller workflow. If a check itself is broken, follow https://github.com/melodic-software/ci-workflows#when-a-check-is-broken.`,
  );
}

export function reportRemovedConfigs(removedConfigs: readonly RemovedConfig[]): void {
  for (const { check, setting, file, input } of removedConfigs) {
    const removal = `${file} is on the base branch but not in this change`;
    if (input === undefined) {
      annotate(
        "notice",
        `${removal}, and no file that ${check} reads is left, so ${check} does not run.`,
      );
      continue;
    }
    annotate(
      "error",
      `${removal}, so ${check} would stop checking code that is still here, such as ${input}. Fix: restore ${file}, or update this branch if the base branch gained ${file} later. If the check must end, first merge a change that keeps ${file} and sets checks.runChecks.${setting} in automation.json to {"enabled": false, "reason": "<category>: <why>: <link to the evidence>"} (category: outside-limit, false-positive, or owner-keep; see schemas/v1/automation.schema.json); then remove ${file}. Not a fix: keeping ${file} under another name, or switching ${check} off in this change.`,
    );
    process.exitCode = 1;
  }
}

export function reportUnexplainedSwitches(settings: readonly string[]): void {
  if (settings.length === 0) return;
  annotate("warning", describeUnexplainedSwitches(settings));
}
