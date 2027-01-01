import {
  escapePlainText,
  formatStickyMarker,
  neutralizeMentions,
} from "#shared/presentation/index.ts";
import type { ActionRequiredLineId, ActionRequiredRules } from "#shared/text-rules/index.ts";

export type ActionRequiredItem =
  | {
      readonly kind: Extract<ActionRequiredLineId, "decision">;
      readonly text: string;
      readonly recommended: string;
    }
  | { readonly kind: Extract<ActionRequiredLineId, "manual-step">; readonly text: string };

const MARKER = formatStickyMarker("work-triage");

function toSentence(text: string): string {
  const line = neutralizeMentions(escapePlainText(text.replaceAll(/[\r\n]+/gu, " "))).trim();
  return /[.?!]$/u.test(line) ? line : `${line}.`;
}

export function renderActionRequiredComment(input: {
  readonly login: string;
  readonly items: readonly ActionRequiredItem[];
  readonly rules: ActionRequiredRules;
}): string {
  const { heading, labels } = input.rules;
  const lines = input.items.map((item) => {
    const request = `- [ ] @${input.login} **${labels[item.kind]}:** ${toSentence(item.text)}`;
    return item.kind === "decision"
      ? `${request} Recommended: ${toSentence(item.recommended)}`
      : request;
  });
  return `${[MARKER, `## ${heading}`, "", ...lines].join("\n")}\n`;
}

export const isActionRequiredComment = (body: string): boolean =>
  body.split(/\r?\n/u, 1)[0]?.trim() === MARKER;
