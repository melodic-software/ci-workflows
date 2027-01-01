import workflowCommands from "#scripts/workflow-commands";

const MAX_NAMED = 3;
const MAX_NAME_CHARS = 120;

export function readEnvironmentProblems(json) {
  if (!json?.trim()) return [];
  try {
    const nested = [JSON.parse(json)].flat(Number.POSITIVE_INFINITY);
    return [...new Set(nested.filter((item) => typeof item === "string" && item.trim() !== ""))];
  } catch {
    return [];
  }
}

function shorten(problem) {
  const line = problem.replaceAll(/\s+/gu, " ").trim();
  return line.length <= MAX_NAME_CHARS ? line : `${line.slice(0, MAX_NAME_CHARS - 3).trimEnd()}...`;
}

export function annotateEnvironmentProblems(problems) {
  if (problems.length === 0) return "";
  const title =
    problems.length === 1 ? "1 environment problem" : `${problems.length} environment problems`;
  const unnamed = problems.length - MAX_NAMED;
  const text = [
    ...problems.slice(0, MAX_NAMED).map((problem) => `- ${shorten(problem)}`),
    ...(unnamed > 0 ? [`- and ${unnamed} more`] : []),
    "The job summary has the full text.",
  ].join("\n");
  return `::warning title=${workflowCommands.escapeProperty(title)}::${workflowCommands.escapeData(text)}\n`;
}
