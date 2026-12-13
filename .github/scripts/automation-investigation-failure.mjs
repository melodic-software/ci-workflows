import process from "node:process";

export const INVESTIGATION_FAILURE_MARKER =
  "<!-- automation-investigation-failure -->";

function sanitizeFailureToken(raw) {
  return String(raw || "")
    .replace(/[\r\n]+/gu, " ")
    .replace(/`/gu, "'")
    .replaceAll("\u2014", "-")
    .replace(/<!--|-->/gu, "")
    .replace(/@/gu, "@\u200b")
    .trim()
    .slice(0, 120);
}

export function buildInvestigationRunUrl(context) {
  const serverUrl = String(context?.serverUrl || "").replace(/\/+$/u, "");
  const owner = context?.repo?.owner;
  const repo = context?.repo?.repo;
  const runId = context?.runId;
  if (!serverUrl || !owner || !repo || !runId) return "";
  return `${serverUrl}/${owner}/${repo}/actions/runs/${runId}`;
}

export function buildInvestigationFailureComment({
  commandLabel,
  runExplore,
  runResearch,
  exploreFailureClass,
  researchFailureClass,
  exploreOutcome,
  researchOutcome,
  runUrl,
}) {
  const phases = [];
  if (runExplore) {
    phases.push(
      `explore (${sanitizeFailureToken(exploreFailureClass || exploreOutcome || "no output")})`,
    );
  }
  if (runResearch) {
    phases.push(
      `research (${sanitizeFailureToken(researchFailureClass || researchOutcome || "no output")})`,
    );
  }
  if (phases.length === 0) {
    const fallback =
      exploreFailureClass ||
      researchFailureClass ||
      exploreOutcome ||
      researchOutcome ||
      "no output";
    phases.push(`investigation (${sanitizeFailureToken(fallback)})`);
  }
  const hitMaxTurns =
    exploreFailureClass === "max-turns" || researchFailureClass === "max-turns";
  const safeCommand = sanitizeFailureToken(commandLabel || "investigation");
  const lines = [
    INVESTIGATION_FAILURE_MARKER,
    `### Automation Investigation: Failed (\`${safeCommand}\`)`,
    "",
    hitMaxTurns
      ? `Investigation execution hit \`max-turns\` without producing structured output (${phases.join(", ")}).`
      : `Investigation execution produced no output (${phases.join(", ")}).`,
  ];
  if (runUrl) {
    lines.push("", `- **Run:** ${runUrl}`);
  }
  const rawCommand = String(commandLabel || "").trim();
  if (rawCommand && rawCommand !== "prune" && rawCommand !== "all") {
    lines.push(
      "",
      `Removing \`${safeCommand}\` so this run does not stall silently. Re-apply the label or inspect the workflow run logs to retry.`,
    );
  } else {
    lines.push(
      "",
      "Inspect the workflow run logs and re-run the investigation command to retry.",
    );
  }
  return `${lines.join("\n")}\n`;
}

export async function compensateInvestigationTracker({
  github,
  context,
  core,
  env = process.env,
}) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const actions = JSON.parse(env.COMPENSATION_ACTIONS || "[]");
  for (const action of Array.isArray(actions) ? actions : []) {
    if (typeof action !== "string") continue;
    if (action.startsWith("revert-added-labels:")) {
      const names = action
        .slice("revert-added-labels:".length)
        .split(",")
        .filter(Boolean);
      for (const name of names) {
        try {
          await github.rest.issues.removeLabel({
            ...context.repo,
            issue_number: issueNumber,
            name,
          });
        } catch (err) {
          if (err?.status !== 404) {
            core.warning(
              `Compensation failed removing label ${name}: ${err?.message || err}`,
            );
          }
        }
      }
    } else if (action.startsWith("restore-command-labels:")) {
      const labels = action
        .slice("restore-command-labels:".length)
        .split(",")
        .filter(Boolean);
      if (labels.length > 0) {
        await github.rest.issues.addLabels({
          ...context.repo,
          issue_number: issueNumber,
          labels,
        });
      }
    }
  }
  throw new Error(
    env.COMPENSATION_SUMMARY ||
      "Investigation tracker write failed and required compensation.",
  );
}
