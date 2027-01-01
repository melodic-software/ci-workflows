"use strict";

const fs = require("node:fs");
const { escapeData } = require("../../scripts/workflow-commands.cjs");
const { flattenSteps } = require("../../scripts/workflow-steps.cjs");
const { parseWorkflowDocument } = require("../../scripts/workflow-yaml.cjs");

const REVIEW_WORKFLOW = ".github/workflows/on-pull-request-review.yml";
const CHECKOUT = /checkout/iu;

function hasTargetTrigger(on) {
  if (typeof on === "string") return on === "pull_request_target";
  if (Array.isArray(on)) return on.includes("pull_request_target");
  return Object.hasOwn(on ?? {}, "pull_request_target");
}

/**
 * The shared zizmor config accepts `pull_request_target` in this file by its name alone.
 * Return each step that a file with that trigger may not have.
 */
function findForbiddenSteps(text) {
  const workflow = parseWorkflowDocument(text);
  if (!hasTargetTrigger(workflow?.on)) return [];
  return Object.entries(workflow.jobs ?? {}).flatMap(([job, { steps }]) =>
    flattenSteps(steps).flatMap((step, index) => {
      const kinds = [
        ...(Object.hasOwn(step, "run") ? ["a `run:` step"] : []),
        ...(CHECKOUT.test(step.uses ?? "") ? ["a checkout"] : []),
      ];
      return kinds.map((kind) => `job ${job}, step ${index + 1}: ${kind}`);
    }),
  );
}

const report = (message) => {
  process.stdout.write(
    `::error file=${REVIEW_WORKFLOW},title=Review trigger::${escapeData(message)}\n`,
  );
  process.exitCode = 1;
};

function main() {
  if (!fs.existsSync(REVIEW_WORKFLOW)) return;
  let problems;
  try {
    problems = findForbiddenSteps(fs.readFileSync(REVIEW_WORKFLOW, "utf8"));
  } catch (error) {
    report(`the file could not be read: ${error.message}. Fix: correct the YAML.`);
    return;
  }
  for (const problem of problems) {
    report(
      `${problem}. A review workflow that uses \`pull_request_target\` may have no checkout and no \`run:\` step. Fix: move the step into a shared action or reusable workflow that reads no pull request code. Not a fix: renaming the file.`,
    );
  }
}

module.exports = { findForbiddenSteps };

if (require.main === module) main();
