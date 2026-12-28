import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { MERGE_RISK_SIGNALS } from "#automation-core/capabilities/pull-request-review";
import {
  DEFAULT_STAGE_ROUTING,
  normalizeStageKey,
  parseAutomationConfig,
} from "#automation-core/config";
import { closestName } from "#automation-core/config/closest-name";
import { CAPABILITY_METADATA } from "#automation-core/types";
import { flattenSteps } from "#scripts/workflow-steps.cjs";
import workflowYaml from "#scripts/workflow-yaml";

import workflowCommands from "../../scripts/workflow-commands.cjs";
import { configFiles, refuse } from "./config-files.mjs";

const { escapeData, escapeProperty } = workflowCommands;
const WORKFLOWS = ".github/workflows";
const WORKFLOW_DIRECTORIES = new Set([
  path.resolve(WORKFLOWS),
  path.join(import.meta.dirname, "..", "..", "workflows"),
]);
const workflowFiles = [...WORKFLOW_DIRECTORIES]
  .filter(existsSync)
  .flatMap((directory) => readdirSync(directory, { withFileTypes: true }))
  .filter((file) => file.isFile() && /\.ya?ml$/u.test(file.name));
const workflows = Map.groupBy(workflowFiles, (file) => path.parse(file.name).name);
const workflowNames = [...workflows.keys()];
const sortWords = (name) => name.split("-").sort().join("-");
const nameBySortedWords = new Map(workflowNames.map((name) => [sortWords(name), name]));

function unknownCapability(id) {
  const closest =
    closestName(id, workflowNames) ??
    nameBySortedWords.get(closestName(sortWords(id), [...nameBySortedWords.keys()]));
  const fix =
    closest === undefined
      ? "use the name of the workflow file that it controls, without the extension, or delete it"
      : `name it "${closest}"`;
  return {
    path: `capabilities.${id}`,
    message: `no workflow file in this repository or in melodic-software/ci-workflows has this name, so the setting may do nothing. Fix: ${fix}.`,
  };
}

function workflowActivities(file) {
  const source = readFileSync(path.join(file.parentPath, file.name), "utf8");
  const workflow = workflowYaml.parseWorkflowDocument(source);
  const names = Object.values(CAPABILITY_METADATA)
    .filter((metadata) => metadata.workflowFile === file.name)
    .flatMap(({ id, allowedEffects }) => [id, ...allowedEffects]);
  for (const [jobId, job] of Object.entries(workflow?.jobs ?? {})) {
    names.push(jobId);
    for (const step of [job, ...flattenSteps(job?.steps)]) {
      names.push(step?.with?.activity, step?.with?.stage);
    }
  }
  return names.filter((name) => typeof name === "string" && !name.includes("${{"));
}

function nameFix(name, known, fallback) {
  const closest = closestName(name, known);
  return closest === undefined ? fallback : `name it "${closest}"`;
}

function activityProblems(setting, id, activities) {
  const known = [id];
  for (const file of workflows.get(id)) {
    try {
      known.push(...workflowActivities(file));
    } catch (error) {
      if (!(error instanceof workflowYaml.WorkflowYamlError)) throw error;
      return [{ path: setting, message: `${WORKFLOWS}/${file.name}: ${error.message}` }];
    }
  }
  const problems = [];
  for (const name of Object.keys(activities)) {
    if (known.includes(name)) continue;
    const fix = nameFix(name, known, `use an activity of "${id}" or delete it`);
    problems.push({
      path: `${setting}.${name}`,
      message: `unknown activity for "${id}". Fix: ${fix}.`,
    });
  }
  return problems;
}

const WORKFLOW_BY_ALIAS = new Map([["ad-hoc", "ad-hoc-agent"]]);

function capabilityProblems(capabilities) {
  return Object.entries(capabilities).flatMap(([name, { activities }]) => {
    const id = WORKFLOW_BY_ALIAS.get(name) ?? name;
    if (!workflows.has(id)) return [unknownCapability(name)];
    return activities ? activityProblems(`capabilities.${name}.activities`, id, activities) : [];
  });
}

function escalationProblems(section, stages) {
  const problems = [];
  for (const [stage, settings] of Object.entries(stages ?? {})) {
    const id = normalizeStageKey(stage);
    const known = id === "merge-risk" ? MERGE_RISK_SIGNALS : DEFAULT_STAGE_ROUTING[id]?.escalateOn;
    for (const [index, item] of (settings.escalateOn ?? []).entries()) {
      const trigger = item.trim();
      if (known?.includes(trigger)) continue;
      const fix = known
        ? nameFix(trigger, known, `use one of ${known.join(", ")}`)
        : `delete escalateOn because "${stage}" ignores it`;
      problems.push({
        path: `${section}.${stage}.escalateOn[${index}]`,
        message: `unknown trigger ${JSON.stringify(trigger)} for "${stage}". Fix: ${fix}.`,
      });
    }
  }
  return problems;
}

for (const file of configFiles()) {
  const jsonText = readFileSync(file, "utf8");
  const outcome = parseAutomationConfig({ jsonText, sourcePath: file });
  if (!outcome.ok) {
    refuse(file, outcome.rejections);
    continue;
  }
  const { stages, execution } = JSON.parse(jsonText);
  const problems = [
    ...capabilityProblems(outcome.config.capabilities),
    ...escalationProblems("stages", stages),
    ...escalationProblems("execution.stages", execution?.stages),
    ...escalationProblems("execution.stageOverrides", execution?.stageOverrides),
  ];
  for (const warning of outcome.warnings) {
    if (problems.some((problem) => problem.path.startsWith(`${warning.path}[`))) continue;
    const msg = `${warning.path}: ${warning.message}`;
    process.stdout.write(`::warning file=${escapeProperty(file)}::${escapeData(msg)}\n`);
  }
  if (problems.length > 0) refuse(file, problems);
}
