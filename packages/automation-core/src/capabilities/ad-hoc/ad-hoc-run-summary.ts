import { isAdHocPrMode } from "./ad-hoc-context.ts";
import { describeOpenWork } from "./ad-hoc-gaps.ts";
import { safeCodeSpan, safeProse } from "./ad-hoc-prose.ts";
import type { AdHocResultJson } from "./ad-hoc-result.ts";

export interface AdHocRunSummaryInput {
  readonly outcome: string;
  readonly mode: string;
  /** Reason of a refusal or of a stop, in the words of the code that decided it. */
  readonly reason: string;
  readonly result: (AdHocResultJson & { readonly branch?: string; readonly title?: string }) | null;
  readonly pullRequest: { readonly number: string; readonly url: string } | null;
  readonly isPushed: boolean;
  readonly reportUrl: string;
  readonly environmentProblems: readonly string[];
  /** Markdown that `renderAdHocReportMarkdown` wrote, so its agent text is already safe. */
  readonly reportMarkdown: string;
  /** Markdown with the commands that recover the patch, or empty. */
  readonly recoveryMarkdown: string;
}

export const OPEN_PULL_REQUEST: Readonly<Record<string, string>> = {
  "changes-proposed": "and every check passed",
  "changes-unverified": "but something is left to check or to do",
  "changes-unfinished": "but the agent stopped before it was done",
};
const READ_LOG = "Read the log of the job that failed, then start the run again.";

const linkTo = (label: string, url: string): string => (url ? `[${label}](${url})` : label);

function countFindings(count: number): string {
  return count === 1 ? "1 finding" : `${count} findings`;
}

function describeReport({ mode, result }: AdHocRunSummaryInput): string {
  const findings = result?.output?.findings.length ?? 0;
  const status = result?.output?.status;
  const ending = isAdHocPrMode(mode) ? "opened no pull request" : "changed nothing";
  if (status === "changes-proposed") {
    return `The agent proposes a change, but mode \`${safeCodeSpan(mode)}\` opens no pull request.`;
  }
  if (status === "clean") {
    return "The agent found nothing to change, but not every check passed.";
  }
  return findings === 0
    ? `The agent wrote a report and ${ending}.`
    : `The agent reported ${countFindings(findings)} and ${ending}.`;
}

function describeSkip({ result, isPushed }: AdHocRunSummaryInput): string {
  if (result?.output?.status === "skipped") return "The agent skipped the task.";
  return isPushed
    ? `The change is on the branch \`${safeCodeSpan(result?.branch ?? "")}\`, but no pull request is open.`
    : "The change of the agent was not published.";
}

function describeFailure({ mode, pullRequest }: AdHocRunSummaryInput): string {
  if (pullRequest) {
    return `The run failed, and pull request ${linkTo(`#${pullRequest.number}`, pullRequest.url)} may be closed.`;
  }
  return isAdHocPrMode(mode) ? "The run failed and opened no pull request." : "The run failed.";
}

function describeResult(input: AdHocRunSummaryInput): string {
  const { outcome, mode, pullRequest } = input;
  const state = OPEN_PULL_REQUEST[outcome];
  if (state !== undefined) {
    const kind = mode === "draft-pr" ? "Draft pull request" : "Pull request";
    const name = pullRequest ? ` ${linkTo(`#${pullRequest.number}`, pullRequest.url)}` : "";
    const title = input.result?.title;
    const subject = title ? `**${safeProse(title)}**\n\n` : "";
    return `${subject}${kind}${name} is open, ${state}.`;
  }
  switch (outcome) {
    case "refused":
      return "The agent did not start, because the run was refused.";
    case "clean":
      return "The agent found nothing to change.";
    case "findings-reported":
      return describeReport(input);
    case "skipped":
      return describeSkip(input);
    default:
      return describeFailure(input);
  }
}

function listOpenPoints(input: AdHocRunSummaryInput): readonly string[] {
  const { outcome, reason, result } = input;
  if (outcome === "refused") return [safeProse(reason)];
  if (OPEN_PULL_REQUEST[outcome] !== undefined) {
    return [
      ...(result?.gaps.unfinished ?? []),
      ...(result?.gaps.unproven ?? []),
      ...(result?.applyHoldLabel
        ? ["The pull request waits for a person, because it has the label `needs-human`."]
        : []),
    ];
  }
  const nextStep = result?.publishNextStep || (outcome === "failed" ? READ_LOG : "");
  return [
    ...(reason ? [`Reason: ${safeProse(reason)}`] : []),
    ...(result?.output ? describeOpenWork(result.output) : []),
    ...(nextStep ? [`Next step: ${safeProse(nextStep)}`] : []),
  ];
}

function renderList(heading: string, points: readonly string[]): string[] {
  return points.length === 0 ? [] : [`### ${heading}`, points.map((p) => `- ${p}`).join("\n")];
}

function renderDetails(title: string, markdown: string): string[] {
  return markdown.trim() === ""
    ? []
    : [`<details>\n<summary>${title}</summary>`, markdown.trim(), "</details>"];
}

export function renderAdHocRunSummary(input: AdHocRunSummaryInput): string {
  const { reportUrl, pullRequest } = input;
  const report = reportUrl && !pullRequest ? ` ${linkTo("Download the report", reportUrl)}.` : "";
  return [
    `${describeResult(input)}${report}`,
    ...renderList("Open points", listOpenPoints(input)),
    ...renderList("Environment problems", input.environmentProblems.map(safeProse)),
    ...renderDetails("Recover the change of the agent", input.recoveryMarkdown),
    ...renderDetails("Full report", input.reportMarkdown),
  ].join("\n\n");
}
