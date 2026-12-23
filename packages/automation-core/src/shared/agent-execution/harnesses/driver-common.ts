/**
 * Preparation steps of the harness driver.
 */

import type { DiscloseLimitsConfig } from "#shared/kernel/index.ts";
import {
  buildStageDiscloseLimits,
  formatLimitsNotice,
} from "../limits-notice.ts";
import {
  type ResolvedMcpServerEntry,
  selectMcpServersForStage,
} from "./mcp-config.ts";
import type { PrepareHarnessInput } from "./types.ts";

/**
 * Builds the limits of the stage and the prompt text that discloses them.
 */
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

/** Selects the MCP servers that the harness input declares for the stage. */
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
