import process from "node:process";

export const INVESTIGATION_FAILURE_MARKER = "<!-- automation-investigation-failure -->";

const LOST_WEB_ACCESS =
  "Research ends this way when it could open no web page or lost web access. The log of the run names the reason.";

function sanitizeFailureToken(raw) {
  return String(raw || "")
    .replace(/[\r\n]+/gu, " ")
    .replace(/`/gu, "'")
    .replaceAll("\u2014", "-")
    .replace(/[<>]/gu, "")
    .replace(/@/gu, "@\u200b")
    .trim()
    .slice(0, 120);
}

function listPhases({
  runExplore,
  runResearch,
  exploreFailureClass,
  researchFailureClass,
  exploreOutcome,
  researchOutcome,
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
  return phases;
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
  const phases = listPhases({
    runExplore,
    runResearch,
    exploreFailureClass,
    researchFailureClass,
    exploreOutcome,
    researchOutcome,
  });
  const hitMaxTurns = exploreFailureClass === "max-turns" || researchFailureClass === "max-turns";
  const safeCommand = sanitizeFailureToken(commandLabel || "investigation");
  const refusedAuthor = researchFailureClass === "untrusted-author";
  const lines = [
    INVESTIGATION_FAILURE_MARKER,
    `### Automation Investigation: Failed (\`${safeCommand}\`)`,
    "",
    hitMaxTurns
      ? `Investigation execution hit \`max-turns\` without producing structured output (${phases.join(", ")}).`
      : `Investigation execution produced no output (${phases.join(", ")}).`,
  ];
  if (researchFailureClass === "incomplete") lines.push("", LOST_WEB_ACCESS);
  if (runUrl) {
    lines.push("", `- **Run:** ${runUrl}`);
  }
  const rawCommand = String(commandLabel || "").trim();
  if (refusedAuthor) {
    lines.push(
      "",
      "Research reads the open web, so it runs only for issues by trusted people or bots of the organization. In a private repository it needs an issue that only people wrote and edited, because bots can quote private code. Someone trusted can open an issue with the question in their own words and request research there.",
    );
  } else if (rawCommand && rawCommand !== "prune" && rawCommand !== "all") {
    lines.push(
      "",
      `Removing \`${safeCommand}\` so this run does not stall silently. Re-apply the label or inspect the workflow run logs to retry.`,
    );
  } else {
    lines.push("", "Inspect the workflow run logs and re-run the investigation command to retry.");
  }
  return `${lines.join("\n")}\n`;
}

function readNames(action, prefix) {
  if (typeof action !== "string" || !action.startsWith(prefix)) return [];
  return action.slice(prefix.length).split(",").filter(Boolean);
}

async function removeLabels({ github, issue, core, names }) {
  for (const name of names) {
    try {
      await github.rest.issues.removeLabel({ ...issue, name });
    } catch (err) {
      if (err?.status !== 404) {
        core.warning(`Compensation failed removing label ${name}: ${err?.message || err}`);
      }
    }
  }
}

export async function compensateInvestigationTracker({ github, context, core, env = process.env }) {
  const issue = { ...context.repo, issue_number: Number(env.ISSUE_NUMBER) };
  const actions = JSON.parse(env.COMPENSATION_ACTIONS || "[]");
  for (const action of Array.isArray(actions) ? actions : []) {
    await removeLabels({ github, issue, core, names: readNames(action, "revert-added-labels:") });
    const labels = readNames(action, "restore-command-labels:");
    if (labels.length > 0) await github.rest.issues.addLabels({ ...issue, labels });
  }
  throw new Error(
    env.COMPENSATION_SUMMARY || "Investigation tracker write failed and required compensation.",
  );
}
