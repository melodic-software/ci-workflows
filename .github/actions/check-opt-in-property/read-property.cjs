"use strict";

async function readOptInProperty({ github, context, core, env = process.env }) {
  const property = env.OPT_IN_PROPERTY || "";
  if (context.eventName !== "schedule") {
    core.info(`Event '${context.eventName}' always runs.`);
    core.setOutput("run", "true");
    return;
  }
  if (property.length === 0) {
    core.setFailed("The 'opt-in-property' input must be non-empty.");
    return;
  }
  const { data } = await github.request(
    "GET /repos/{owner}/{repo}/properties/values",
    context.repo,
  );
  const value = data.find((entry) => entry.property_name === property)?.value;
  if (value !== "true") {
    core.notice(
      `Property '${property}' is ${JSON.stringify(value ?? null)}, not "true"; ` +
        "skipping the scheduled online link check.",
    );
    core.setOutput("run", "false");
    return;
  }
  core.setOutput("run", "true");
}

module.exports = { readOptInProperty };
