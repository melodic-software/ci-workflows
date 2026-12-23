const NEEDS_NO_REASON = new Set(["biomeIncludePlugins", "checkJsonschema"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isOff = (value: unknown): boolean => typeof value === "boolean" && !value;

const entriesOf = (value: unknown): [string, unknown][] =>
  isRecord(value) ? Object.entries(value) : [];

export function listUnexplainedSwitches(
  document: Readonly<Record<string, unknown>> | undefined,
): string[] {
  const checks = isRecord(document?.checks) ? document.checks : {};
  const { runChecks, staticAnalysis } = checks;
  const tools = isRecord(staticAnalysis) ? staticAnalysis.tools : undefined;
  return [
    ...entriesOf(runChecks)
      .filter(([key, value]) => !NEEDS_NO_REASON.has(key) && isOff(value))
      .map(([key]) => `checks.runChecks.${key}`),
    ...entriesOf(tools)
      .filter(
        ([, entry]) =>
          isRecord(entry) && isOff(entry.enabled) && entry.reason === undefined,
      )
      .map(([key]) => `checks.staticAnalysis.tools.${key}`),
  ];
}

export const describeUnexplainedSwitches = (
  settings: readonly string[],
): string =>
  `these settings switch a check off and do not say why: ${settings.join(", ")}. This will fail later. Fix: delete the setting, so that the check runs, and correct what it reports. Only when a category applies, keep it off with {"enabled": false, "reason": "<category>: <why>: <link to the evidence>"} in checks.runChecks, or in checks.staticAnalysis.tools for a tool that has an entry there. The categories are outside-limit (a tool or owner outside this file forces it), false-positive (the rule matches text that is not its target), owner-keep (an owner decision keeps it, with its link in the reason). Not a fix: advisory mode, or a reason that is not true.`;
