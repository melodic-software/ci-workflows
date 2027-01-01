import { isHarnessProblemInput } from "#automation-core/telemetry";
import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import reporter from "../report-harness-problem/report.cjs";
import { reportsWithFingerprint } from "../run-automation-core/commands/harness-problems.ts";
import { HARNESS_PROBLEM_STATUS } from "./work-status.mjs";

const { asCode, reportStop } = reporter;

async function openIssues({ github, context, core, issueNumber }, problems) {
  const reported = [];
  for (const problem of problems) {
    try {
      const issue = await reportStop({
        github,
        context,
        core,
        problem,
        buildLabel: RUN_IMPLEMENT_LABEL,
      });
      reported.push({ ...problem, issue });
    } catch (error) {
      core.warning(`Could not report ${problem.subject}: ${error?.message || error}`);
      reported.push(problem);
    }
  }
  if (reported.length === 0 || reported.some(({ issue }) => !issue)) {
    core.warning(
      `What stopped the build of issue #${issueNumber} is not reported in full, so a person is needed.`,
    );
  }
  return reported;
}

export async function resolveHarnessStop({ status, data, ...options }) {
  if (status !== HARNESS_PROBLEM_STATUS) return { status, problems: [] };
  const listed = Array.isArray(data.harness_problems) ? data.harness_problems : [];
  const reports = reportsWithFingerprint(
    "work-implementation",
    listed.filter(isHarnessProblemInput),
  );
  const problems = await openIssues(options, reports);
  const hasDecision = String(data.escalation_reason || "").trim() !== "";
  const isTracked = problems.length > 0 && problems.every(({ issue }) => issue);
  return { status: hasDecision || !isTracked ? "needs-human" : status, problems };
}

export function describeHarnessProblems(problems) {
  if (problems.length === 0) return [];
  const issues = problems.filter(({ issue }) => issue).map(({ issue }) => `#${issue}`);
  const lines = problems.map(
    ({ subject, summary, issue }) =>
      `- ${asCode(subject)}: ${asCode(summary)}${issue ? ` (#${issue})` : ""}`,
  );
  const isOne = issues.length === 1;
  return [
    "",
    "#### Missing in the Environment",
    "",
    ...lines,
    ...(issues.length > 0
      ? [
          "",
          `Start this issue again after ${issues.join(", ")} ${isOne ? "is" : "are"} closed. Before that, the build stops again.`,
        ]
      : []),
  ];
}
