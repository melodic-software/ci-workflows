"use strict";

const FEATURE_UNAVAILABLE_403_RE =
  /custom (?:property|properties)|not (?:available|enabled|supported)|organization|upgrade|plan|enterprise|feature|resource not accessible/iu;

function errorStatus(error) {
  const raw = error?.status ?? error?.response?.status;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : null;
}

function isCustomPropertiesUnavailable(error) {
  const status = errorStatus(error);
  if (status === 404) return true;
  if (status === 403) {
    return FEATURE_UNAVAILABLE_403_RE.test(String(error?.message ?? ""));
  }
  return false;
}

function isVariableUnavailable(error) {
  const status = errorStatus(error);
  return status === 404 || status === 403;
}

async function resolveFallback({
  github,
  context,
  core,
  property,
  status,
  env,
}) {
  const fallbackValue = String(env.FALLBACK_VALUE ?? "").trim();
  if (fallbackValue.length > 0) {
    const enabled = fallbackValue.toLowerCase() === "true";
    core.notice(
      `Custom properties unavailable (HTTP ${status}, reason=custom-properties-unavailable); ` +
        `using fallback-value=${JSON.stringify(fallbackValue)} for '${property}' (run=${enabled}).`,
    );
    core.setOutput("run", enabled ? "true" : "false");
    return;
  }

  const fallbackVariable = String(env.FALLBACK_VARIABLE ?? "").trim();
  if (fallbackVariable.length > 0) {
    try {
      const { data } = await github.request(
        "GET /repos/{owner}/{repo}/actions/variables/{name}",
        { ...context.repo, name: fallbackVariable },
      );
      const value = String(data?.value ?? "").trim();
      const enabled = value.toLowerCase() === "true";
      core.notice(
        `Custom properties unavailable (HTTP ${status}, reason=custom-properties-unavailable); ` +
          `repository variable '${fallbackVariable}' is ${JSON.stringify(value || null)} (run=${enabled}).`,
      );
      core.setOutput("run", enabled ? "true" : "false");
      return;
    } catch (varError) {
      if (!isVariableUnavailable(varError)) throw varError;
      const varStatus = errorStatus(varError);
      core.notice(
        `Custom properties unavailable (HTTP ${status}, reason=custom-properties-unavailable) ` +
          `and fallback variable '${fallbackVariable}' unavailable (HTTP ${varStatus}); skipping scheduled run.`,
      );
      core.setOutput("run", "false");
      return;
    }
  }

  core.notice(
    `Custom properties unavailable for ${context.repo.owner}/${context.repo.repo} ` +
      `(HTTP ${status}, reason=custom-properties-unavailable); skipping scheduled run for '${property}'.`,
  );
  core.setOutput("run", "false");
}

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
  let data;
  try {
    ({ data } = await github.request(
      "GET /repos/{owner}/{repo}/properties/values",
      context.repo,
    ));
  } catch (error) {
    if (!isCustomPropertiesUnavailable(error)) throw error;
    await resolveFallback({
      github,
      context,
      core,
      property,
      status: errorStatus(error),
      env,
    });
    return;
  }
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

module.exports = { isCustomPropertiesUnavailable, readOptInProperty };
