import process from "node:process";

import { DEFAULT_REVIEW_POLICY, REVIEW_POLICY_NAMES } from "#automation-core/config";
import { escapeMarkdownTableCell } from "#automation-core/presentation";
import type { ReviewPolicy } from "#automation-core/types";

import type { CommandExecutionContext } from "./batch.ts";
import { pickFields, readTrimmedString } from "./payload.ts";
import { loadWorkspaceConfig } from "./shared.ts";

export function renderReviewPolicyDifferences(
  policy: ReviewPolicy,
  configPath: string,
  optionOrigins: Readonly<Partial<Record<keyof ReviewPolicy, string>>> = {},
): string {
  const rows = REVIEW_POLICY_NAMES.filter(
    (name) => policy[name] !== DEFAULT_REVIEW_POLICY[name],
  ).map((name) => {
    const origin = optionOrigins[name] ?? `\`reviewPolicy.${name}\` in \`${configPath}\``;
    return `| \`${name}\` | ${policy[name]} | ${DEFAULT_REVIEW_POLICY[name]} | ${escapeMarkdownTableCell(origin)} |`;
  });
  if (rows.length === 0) return "";
  return [
    "### Review policy values that differ from the default",
    "",
    "| Value | Here | Default | Origin |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

function readCooldownMinutes(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
  const text = readTrimmedString(raw);
  return /^\d+$/u.test(text) ? Number.parseInt(text, 10) : undefined;
}

const MAX_ROUNDS_REMOVAL = "2027-04-01";

/** The workflow options of a repair win over automation.json while they exist. */
export function resolveRepairPolicy(
  ctx: CommandExecutionContext,
  payload: Readonly<Record<string, unknown>>,
): { readonly policy: ReviewPolicy; readonly differences: string } {
  const { config } = loadWorkspaceConfig(ctx);
  const { maxRounds = 0 } = pickFields(payload, "number", ["maxRounds"]);
  const cooldownMinutes = readCooldownMinutes(payload.activeAuthorCooldownMinutes);
  const hasMaxRounds = maxRounds >= 1;
  if (hasMaxRounds) {
    const warn = ctx.warn ?? ((text: string) => void process.stderr.write(`::warning::${text}\n`));
    warn(
      `The workflow option max-rounds goes away on ${MAX_ROUNDS_REMOVAL}. Fix: set reviewPolicy.maxRepairRounds in ${config.policy.path} and remove the option.`,
    );
  }
  const policy: ReviewPolicy = {
    ...config.reviewPolicy,
    ...(hasMaxRounds ? { maxRepairRounds: Math.trunc(maxRounds) } : {}),
    ...(cooldownMinutes === undefined ? {} : { authorCooldownMinutes: cooldownMinutes }),
  };
  const differences = renderReviewPolicyDifferences(policy, config.policy.path, {
    ...(hasMaxRounds
      ? { maxRepairRounds: `workflow option \`max-rounds\`, removed on ${MAX_ROUNDS_REMOVAL}` }
      : {}),
    ...(cooldownMinutes === undefined
      ? {}
      : { authorCooldownMinutes: "workflow option `active-author-cooldown-minutes`" }),
  });
  return { policy, differences };
}
