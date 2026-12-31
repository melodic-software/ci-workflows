import {
  type AllowedEffect,
  type DiscloseLimitsConfig,
  SecurityGuardError,
} from "#shared/kernel/index.ts";

import { buildStageDiscloseLimits, formatLimitsNotice } from "../limits-notice.ts";
import { type ResolvedMcpServerEntry, selectMcpServersForStage } from "./mcp-config.ts";
import { findRunnerInstallRoot } from "./runner-files.ts";
import type { PrepareHarnessInput } from "./types.ts";

export const WORKSPACE_WRITE_EFFECTS: ReadonlySet<AllowedEffect> = new Set([
  "branch-push",
  "pull-request-write",
]);

export function assertHostedRunnerOnly(harnessName: string, input: PrepareHarnessInput): void {
  const hostEnv = input.baseEnv ?? process.env;
  const runnerEnvironment = (hostEnv.RUNNER_ENVIRONMENT ?? "").trim();
  if (runnerEnvironment === "github-hosted") {
    return;
  }
  if (runnerEnvironment === "self-hosted") {
    throw new SecurityGuardError(
      "SELF_HOSTED_RUNNER_READ_DENY_UNSUPPORTED",
      `${harnessName} driver refuses self-hosted runners until sandboxed read-deny of runner registration files is supported`,
    );
  }
  const onActions = (hostEnv.GITHUB_ACTIONS ?? process.env.GITHUB_ACTIONS) === "true";
  const runnerRoot = input.runnerInstallRoot ?? (onActions ? findRunnerInstallRoot() : undefined);
  if (runnerRoot !== undefined && runnerRoot.trim() !== "") {
    throw new SecurityGuardError(
      "SELF_HOSTED_RUNNER_READ_DENY_UNSUPPORTED",
      `${harnessName} driver refuses runner host (${runnerRoot}) until sandboxed read-deny of runner registration files is supported`,
    );
  }
}

export function buildStageLimits(
  input: PrepareHarnessInput,
  stage: string,
  options?: { readonly maxTurns?: boolean | undefined },
): { readonly discloseLimits: DiscloseLimitsConfig; readonly limitsNotice: string } {
  const discloseLimits = buildStageDiscloseLimits({
    stage,
    timeoutMs: input.timeoutMs,
    startedAtMs: input.startedAtMs,
    maxTurns: options?.maxTurns,
  });
  return {
    discloseLimits,
    limitsNotice: formatLimitsNotice(discloseLimits, input.invocation.maxTurns, {
      maxSubagents: input.invocation.maxSubagents,
    }),
  };
}

export function selectStageMcpServers(
  input: PrepareHarnessInput,
  stage: string,
): readonly ResolvedMcpServerEntry[] {
  return selectMcpServersForStage({
    servers: input.mcpServers,
    stage,
    mcpSecrets: input.mcpSecrets,
    allowInsecureLocalHttp: input.allowInsecureLocalHttp,
  });
}
