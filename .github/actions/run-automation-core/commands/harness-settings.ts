import { loadConfig } from "#automation-core/config";
import { type AgentInvocation, type HarnessId, SecurityGuardError } from "#automation-core/types";

function parseHarnessSettings(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new SecurityGuardError("INVALID_HARNESS_SETTINGS", "harnessSettings must be valid JSON");
  }
}

export function harnessSettingsFor(
  harness: HarnessId,
  raw: unknown,
): AgentInvocation["harnessSettings"] {
  if (harness !== "claude-code" || raw === undefined || raw === "") return undefined;
  const harnessSettings = typeof raw === "string" ? parseHarnessSettings(raw) : raw;
  const { execution } = loadConfig({ raw: { schemaVersion: 1, execution: { harnessSettings } } });
  return execution.harnessSettings["claude-code"];
}
