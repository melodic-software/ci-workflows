import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export interface MergeKillSwitchResult {
  readonly enabled: boolean;
  readonly skipStatus: string;
  readonly skipReason: string;
  readonly summaryMarkdown: string;
}

export function evaluateMergeKillSwitch(
  env: NodeJS.ProcessEnv,
): MergeKillSwitchResult {
  if (env.ORG_ON === "true" && env.REPO_ON === "true") {
    return {
      enabled: true,
      skipStatus: "",
      skipReason: "",
      summaryMarkdown: "",
    };
  }
  const prNumber = env.PR_NUMBER ?? "";
  return {
    enabled: false,
    skipStatus: "skipped-automation-off",
    skipReason: "automation-lanes-disabled",
    summaryMarkdown: `#### Auto-Merge: PR #${prNumber}\n\n- Status: \`skipped-automation-off\` (\`automation-lanes-disabled\`)\n`,
  };
}

export function main(env: NodeJS.ProcessEnv = process.env): number {
  const result = evaluateMergeKillSwitch(env);
  const outputPath = env.GITHUB_OUTPUT;
  if (outputPath) {
    if (result.enabled) {
      fs.appendFileSync(outputPath, "enabled=true\n");
    } else {
      fs.appendFileSync(
        outputPath,
        `enabled=false\nskip-status=${result.skipStatus}\nskip-reason=${result.skipReason}\n`,
      );
    }
  }
  if (result.summaryMarkdown && env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, result.summaryMarkdown);
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main();
}
