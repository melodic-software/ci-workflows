import type { PrTextRules } from "../text-rules/text-rules.ts";
import { type PrRisk, RISK_NOT_REPORTED } from "./pr-risk.ts";
import { escapeTags, sanitizeProseLine } from "./prose-line.ts";
import { sanitizeInlineText } from "./sanitizer.ts";
import { boundCommentBody, GITHUB_COMMENT_LIMIT } from "./sticky-comment.ts";

const NO_SUMMARY = "The run reported no summary.";
const NO_VERIFICATION = "Nothing was recorded as checked.";
const DOOR_TEXT: Readonly<Record<PrRisk["door"], string>> = Object.freeze({
  "two-way": "Two-way door.",
  "one-way": "One-way door.",
});
const ISSUE_REFERENCE = /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+$/;

type ShortenText = (text: string, maxLength: number) => string;

export interface PrTextSections {
  readonly summary: string;
  readonly otherSections?: string;
  readonly verification: string;
  readonly risk: string;
  readonly closingRefs?: readonly string[] | undefined;
  readonly marker?: string;
  readonly shorten?: ShortenText;
}

export interface PrTextInput {
  readonly summary: string;
  readonly verification?: string;
  readonly unverified?: readonly string[];
  readonly risk?: PrRisk | null | undefined;
  readonly cleanRiskText?: (text: string) => string;
  readonly closingRefs?: readonly string[] | undefined;
  readonly marker?: string;
  readonly shorten?: ShortenText;
}

export interface PrBriefingInput {
  readonly summaryLines: readonly string[];
  readonly verificationLines: readonly string[];
  readonly unverified?: readonly string[];
  readonly risk?: PrRisk | null | undefined;
  readonly closingRefs?: readonly string[];
}

const joinBlocks = (blocks: readonly string[]): string =>
  blocks
    .map((block) => block.trim())
    .filter((block) => block !== "")
    .join("\n\n");

const labelText = (label: string, text: string): string => `**${label}:** ${text}`;

const cleanLine = (line: string): string => sanitizeProseLine(line, { keepsCode: true });

export function toProseBullets(lines: readonly string[]): string {
  return lines
    .map(cleanLine)
    .filter((line) => line !== "")
    .map((line) => `- ${line}`)
    .join("\n");
}

export function renderPrVerification(
  checked: string,
  unverified: readonly string[],
  risk: PrRisk | null | undefined,
  { pullRequest: { labels } }: PrTextRules,
): string {
  const open = unverified.map((text) => text.trim()).filter((text) => text !== "");
  const isEmpty = checked.trim() === "" && open.length === 0;
  const unchecked = [
    ...(isEmpty ? [NO_VERIFICATION] : open),
    ...(risk === undefined ? [RISK_NOT_REPORTED] : []),
  ];
  return joinBlocks([checked, ...unchecked.map((text) => labelText(labels.unverified, text))]);
}

export function renderPrRisk(
  risk: PrRisk | null | undefined,
  { pullRequest: { labels }, states }: PrTextRules,
  clean = (text: string): string => escapeTags(cleanLine(text)),
): string {
  if (!risk) return states["none-known"];
  return joinBlocks([
    labelText(labels.reversibility, `${DOOR_TEXT[risk.door]} ${clean(risk.rollback)}`),
    labelText(labels["blast-radius"], clean(risk.blastRadius)),
    ...risk.loosenedChecks.map((text) => labelText(labels["loosened-checks"], clean(text))),
  ]);
}

export function joinPrSections(
  {
    summary,
    otherSections = "",
    verification,
    risk,
    closingRefs = [],
    marker = "",
    shorten = boundCommentBody,
  }: PrTextSections,
  { pullRequest: { headings } }: PrTextRules,
): string {
  const references = [...new Set(closingRefs.map(sanitizeInlineText))];
  const closing = references
    .filter((reference) => ISSUE_REFERENCE.test(reference))
    .map((reference) => `Closes ${reference}`)
    .join("\n");
  const arrange = (parts: Readonly<Record<"summary" | "others" | "checks" | "risk", string>>) =>
    joinBlocks([
      `## ${headings.summary}\n\n${parts.summary}`,
      parts.others,
      `## ${headings.verification}\n\n${parts.checks}`,
      `## ${headings.risk}\n\n${parts.risk}`,
      closing,
      marker,
    ]);
  const full = {
    summary: summary.trim() || NO_SUMMARY,
    others: otherSections,
    checks: verification,
    risk,
  };
  const text = arrange(full);
  if (text.length <= GITHUB_COMMENT_LIMIT) return text;
  const share = Math.floor(GITHUB_COMMENT_LIMIT / 4);
  const cut = {
    others: shorten(full.others, share),
    checks: shorten(full.checks, share),
    risk: shorten(full.risk, share / 2),
  };
  const taken = arrange({ ...cut, summary: "" }).length + "\n\n".length;
  return arrange({ ...cut, summary: shorten(full.summary, GITHUB_COMMENT_LIMIT - taken) });
}

export function renderPrText(
  { summary, verification = "", unverified = [], risk, cleanRiskText, ...rest }: PrTextInput,
  rules: PrTextRules,
): string {
  return joinPrSections(
    {
      ...rest,
      summary,
      verification: renderPrVerification(verification, unverified, risk, rules),
      risk: renderPrRisk(risk, rules, cleanRiskText),
    },
    rules,
  );
}

export function describeIsolatedCheck(check: {
  readonly verification_command: string;
  readonly verification_passed: boolean;
}): Pick<PrBriefingInput, "verificationLines" | "unverified"> {
  const { verification_command: command, verification_passed: passed } = check;
  return command === ""
    ? { verificationLines: [], unverified: ["The run reported no verification command."] }
    : {
        verificationLines: [
          `Ran \`${command}\` inside isolated execution (passed=${String(passed)}).`,
        ],
      };
}

export function renderPrBriefing(
  { summaryLines, verificationLines, unverified = [], ...rest }: PrBriefingInput,
  rules: PrTextRules,
): string {
  return renderPrText(
    {
      ...rest,
      summary: toProseBullets(summaryLines),
      verification: toProseBullets(verificationLines),
      unverified: unverified.map(cleanLine),
    },
    rules,
  );
}
