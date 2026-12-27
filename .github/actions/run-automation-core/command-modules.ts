/**
 * The module that serves each `run-automation-core` command. `cli.ts` loads commands from this
 * table, and the review contract digest reads it to find the modules that a workflow step runs.
 */

export interface LazyModuleSpec {
  readonly specifier: string;
  readonly exportName: string;
}

function buildModuleIndex(
  groups: readonly (readonly [string, string, readonly string[]])[],
): Readonly<Record<string, LazyModuleSpec>> {
  const index: Record<string, LazyModuleSpec> = {};
  for (const [specifier, exportName, commands] of groups) {
    const spec = Object.freeze({ specifier, exportName });
    for (const command of commands) {
      index[command] = spec;
    }
  }
  return Object.freeze(index);
}

export const COMMAND_MODULE_SPECS = buildModuleIndex([
  [
    "./commands/config.ts",
    "CONFIG_COMMANDS",
    ["resolve-config", "resolve-prompt", "plan-stage-dag"],
  ],
  ["./commands/pr-diff.ts", "PR_DIFF_COMMANDS", ["select-diff-paths", "partition-pr-diff"]],
  [
    "./commands/pr-verdicts.ts",
    "PR_VERDICT_COMMANDS",
    ["score-merge-risk", "detect-open-pr-overlap", "render-verdict-comment", "reduce-pr-verdicts"],
  ],
  [
    "./commands/pr-pipeline.ts",
    "PR_PIPELINE_COMMANDS",
    ["evaluate-auto-merge", "classify-dependabot-tier"],
  ],
  [
    "./commands/unblock.ts",
    "UNBLOCK_COMMANDS",
    ["evaluate-unblock", "render-unblock-comment", "validate-resolved-threads"],
  ],
  ["./commands/work-admission.ts", "ADMISSION_COMMANDS", ["admit-work-items"]],
  ["./commands/simplify-code.ts", "SIMPLIFY_COMMANDS", ["simplify-code"]],
  ["./commands/tidy-code.ts", "TIDY_COMMANDS", ["tidy-code"]],
  [
    "./commands/work-simplify.ts",
    "WORK_SIMPLIFY_COMMANDS",
    ["allocate-wip-slots", "triage-bot-threads", "resolve-pr-template", "normalize-pr-body"],
  ],
  [
    "./commands/triage.ts",
    "TRIAGE_COMMANDS",
    [
      "evaluate-work-triage-admission",
      "evaluate-work-triage-dedup",
      "render-triage-comment",
      "preclassify-work-triage",
      "build-triage-investigation-handoff",
    ],
  ],
  [
    "./commands/investigation.ts",
    "INVESTIGATION_COMMANDS",
    [
      "evaluate-existing-fix-precheck",
      "render-investigation-comment",
      "plan-investigation-compensation",
    ],
  ],
  ["./commands/checks.ts", "CHECKS_COMMANDS", ["render-summary", "evaluate-checks"]],
  ["./commands/harness-problems.ts", "HARNESS_PROBLEM_COMMANDS", ["report-harness-problems"]],
  [
    "./commands/scan-architecture-context.ts",
    "SCAN_ARCHITECTURE_CONTEXT_COMMANDS",
    ["prepare-architecture-context"],
  ],
  [
    "./commands/scan-architecture.ts",
    "SCAN_ARCHITECTURE_COMMANDS",
    ["filter-architecture-disclosures"],
  ],
  [
    "./commands/mutation-plan.ts",
    "MUTATION_PLAN_COMMANDS",
    ["resolve-mutation-config", "build-mutation-partitions"],
  ],
  ["./commands/mutation-exec.ts", "MUTATION_EXEC_COMMANDS", ["execute-mutation-partition"]],
  [
    "./commands/mutation-triage.ts",
    "MUTATION_TRIAGE_COMMANDS",
    ["prepare-survivor-triage", "merge-verify-classify-mutations"],
  ],
  ["./commands/telemetry.ts", "TELEMETRY_SYNC_COMMANDS", ["derive-trace-context"]],
  ["./commands/telemetry-analysis.ts", "TELEMETRY_ANALYSIS_COMMANDS", ["analyze-telemetry"]],
  [
    "./commands/policy-classifier.ts",
    "POLICY_CLASSIFIER_COMMANDS",
    [
      "resolve-policy-cascade",
      "plan-semantic-classifier",
      "evaluate-semantic-classifier",
      "evaluate-red-main-recovery",
    ],
  ],
  ["./commands/adapters.ts", "ADAPTER_SYNC_COMMANDS", ["resolve-adapter"]],
  ["./commands/telemetry.ts", "TELEMETRY_ASYNC_COMMANDS", ["emit-telemetry"]],
  ["./commands/adapters.ts", "ADAPTER_ASYNC_COMMANDS", ["invoke-agent-adapter"]],
  ["./commands/pr-verdicts.ts", "PR_VERDICT_ASYNC_COMMANDS", ["await-codex-fallback"]],
]);
