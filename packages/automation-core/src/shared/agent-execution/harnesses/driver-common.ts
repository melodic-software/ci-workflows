import type { DiscloseLimitsConfig } from "#shared/kernel/index.ts";

import { buildStageDiscloseLimits, formatLimitsNotice } from "../limits-notice.ts";
import { type ResolvedMcpServerEntry, selectMcpServersForStage } from "./mcp-config.ts";
import type { PrepareHarnessInput } from "./types.ts";

export function buildStageLimits(
  input: PrepareHarnessInput,
  stage: string,
): {
  readonly discloseLimits: DiscloseLimitsConfig;
  readonly limitsNotice: string;
} {
  const discloseLimits = buildStageDiscloseLimits({
    stage,
    timeoutMs: input.timeoutMs,
    startedAtMs: input.startedAtMs,
  });
  return {
    discloseLimits,
    limitsNotice: formatLimitsNotice(discloseLimits, input.invocation.maxTurns),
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
