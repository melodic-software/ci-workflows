"use strict";

const { writeGithubOutputs } = require("#automation-core/runtime");
const { mergeActionOptions } = require("../../scripts/merge-action-options.mts");
const gate = require("./gate.cjs");
const { FALLBACK_REASONS } = require("../report-lane-outcome/classify.cjs");
const { secretName } = require("./credential-secrets.cjs");

const NEXT = { key: "subscription", subscription: "fallback", fallback: "" };
const HANDOFF_REASONS = {
  key: ["credit-stop", "auth"],
  subscription: ["limit-stop", "credit-stop", "auth"],
  fallback: [],
};
const ROLE = /^[a-z][a-z0-9-]{0,39}$/u;

const isTrue = (value) => String(value ?? "") === "true";

function reasonOf(value, allowed = FALLBACK_REASONS) {
  const text = String(value ?? "").trim();
  return allowed.includes(text) ? text : "";
}

const handOn = (nextLeg = "", nextReason = "") => ({
  "next-leg": nextLeg,
  "next-reason": nextReason,
});

function start({ skipKey }) {
  return skipKey ? handOn("subscription", "credit-stop") : handOn("key");
}

function leg({ leg, role, selected = "", held = false, reason = "", ...flags }) {
  const credentialSet = isTrue(flags.credentialSet);
  const fallbackSet = isTrue(flags.fallbackSet);
  const keyOff = isTrue(flags.keyOff);
  const name = secretName(role, leg);
  const keySkipped = leg === "key" && (held === true || String(selected).trim() === "subscription");
  const off = leg === "key" && !held && keyOff;
  const present = credentialSet && !keySkipped && !off;
  const outputs = {
    present: String(present),
    "fallback-ready": String(fallbackSet),
    "key-skipped": String(keySkipped),
    "fallback-reason": leg === "key" ? "" : reasonOf(reason),
    "secret-name": name,
    state: JSON.stringify({
      leg,
      present,
      "key-skipped": keySkipped,
      "fallback-ready": fallbackSet,
    }),
  };
  let line;
  if (keySkipped) {
    line = `::notice::${name}'s last credit stop is inside the key-credit window; the subscription job runs.`;
  } else if (off) {
    line = `::warning::key-off is true, so ${name} is held off; the subscription job runs.`;
  } else if (credentialSet) {
    line = `select-model-credential: the ${leg} leg runs on ${name}.`;
  } else {
    line = `::warning::${name} is empty; this job's model does not run.`;
  }
  return { outputs, lines: [line] };
}

function next({ state, handoff, handoffReason }) {
  let parsed;
  try {
    parsed = JSON.parse(String(state ?? ""));
  } catch {
    parsed = null;
  }
  const leg = parsed?.leg;
  if (!Object.hasOwn(NEXT, leg) || typeof parsed.present !== "boolean") {
    return handOn();
  }
  const following = NEXT[leg];
  if (following === "") return handOn();
  if (!parsed.present) {
    if (leg === "key") {
      return handOn(following, parsed["key-skipped"] === true ? "credit-stop" : "no-key");
    }
    return parsed["fallback-ready"] === true ? handOn(following, "no-key") : handOn();
  }
  const reason = reasonOf(handoffReason, HANDOFF_REASONS[leg]);
  return isTrue(handoff) && reason !== "" ? handOn(following, reason) : handOn();
}

async function readCredit(env, lines, fetchImpl, now) {
  try {
    const role = String(env.INPUT_ROLE ?? "").trim();
    const { verdict, lines: gateLines } = await gate.main(
      {
        ...env,
        KEY_JOB: env.INPUT_KEY_JOB ?? "",
        KEY_SECRET: ROLE.test(role) ? secretName(role, "key") : "",
        WINDOW_HOURS: env.INPUT_WINDOW_HOURS ?? "",
        PROBE_MINUTES: env.INPUT_PROBE_MINUTES ?? "",
        RESET_AT: env.INPUT_RESET_AT ?? "",
      },
      fetchImpl,
      now,
    );
    lines.push(...gateLines);
    return verdict.skip === true;
  } catch {
    lines.push("select-model-credential: the credit history was not read; the key runs");
    return false;
  }
}

const SELECT_OPTION_SPECS = [
  { key: "leg", envVar: "INPUT_LEG", defaultValue: "" },
  { key: "role", envVar: "INPUT_ROLE", defaultValue: "" },
  {
    key: "credential-set",
    envVar: "INPUT_CREDENTIAL_SET",
    defaultValue: "false",
  },
  {
    key: "fallback-set",
    envVar: "INPUT_FALLBACK_SET",
    defaultValue: "false",
  },
  { key: "key-off", envVar: "INPUT_KEY_OFF", defaultValue: "" },
  { key: "selected", envVar: "INPUT_SELECTED", defaultValue: "" },
  { key: "reason", envVar: "INPUT_REASON", defaultValue: "" },
  { key: "state", envVar: "INPUT_STATE", defaultValue: "" },
  { key: "handoff", envVar: "INPUT_HANDOFF", defaultValue: "" },
  { key: "handoff-reason", envVar: "INPUT_HANDOFF_REASON", defaultValue: "" },
  { key: "key-job", envVar: "INPUT_KEY_JOB", defaultValue: "" },
  { key: "window-hours", envVar: "INPUT_WINDOW_HOURS", defaultValue: "" },
  { key: "reset-at", envVar: "INPUT_RESET_AT", defaultValue: "" },
  { key: "probe-minutes", envVar: "INPUT_PROBE_MINUTES", defaultValue: "" },
];

const text = (value) => String(value ?? "").trim();

function runNext(env, state) {
  const outputs = next({
    state,
    handoff: env.INPUT_HANDOFF,
    handoffReason: env.INPUT_HANDOFF_REASON,
  });
  const line =
    outputs["next-leg"] === ""
      ? "select-model-credential: no next leg"
      : `select-model-credential: the ${outputs["next-leg"]} job runs next (${outputs["next-reason"]})`;
  return { outputs, lines: [line] };
}

async function runLeg(env, mode, fetchImpl, now) {
  const role = text(env.INPUT_ROLE);
  if (!ROLE.test(role)) {
    throw new Error(`role ${JSON.stringify(role)} is not a lower-case kebab role name`);
  }
  const lines = [];
  const selected = text(env.INPUT_SELECTED);
  const readsCredit =
    mode === "key" && selected !== "subscription" && text(env.INPUT_KEY_JOB) !== "";
  const decided = leg({
    leg: mode,
    role,
    selected,
    credentialSet: env.INPUT_CREDENTIAL_SET,
    fallbackSet: env.INPUT_FALLBACK_SET,
    keyOff: env.INPUT_KEY_OFF,
    held: readsCredit && (await readCredit(env, lines, fetchImpl, now)),
    reason: env.INPUT_REASON,
  });
  return { outputs: decided.outputs, lines: [...lines, ...decided.lines] };
}

async function runStart(env, fetchImpl, now) {
  const lines = [];
  return { outputs: start({ skipKey: await readCredit(env, lines, fetchImpl, now) }), lines };
}

async function run(env, fetchImpl, now) {
  const mode = text(env.INPUT_LEG);
  if (mode === "") return runNext(env, text(env.INPUT_STATE));
  if (mode === "start") return runStart(env, fetchImpl, now);
  if (Object.hasOwn(NEXT, mode)) return runLeg(env, mode, fetchImpl, now);
  throw new Error(`leg ${JSON.stringify(mode)} is not start, key, subscription or fallback`);
}

async function main(rawEnv = process.env, fetchImpl = globalThis.fetch, now = () => new Date()) {
  const env = mergeActionOptions({
    env: rawEnv,
    specs: SELECT_OPTION_SPECS,
    optionsJsonEnvVar:
      rawEnv.INPUT_OPTIONS_JSON === undefined ? "OPTIONS_JSON" : "INPUT_OPTIONS_JSON",
    forbiddenKeys: ["github-token"],
  });
  const { outputs, lines } = await run(env, fetchImpl, now);
  writeGithubOutputs(outputs, env.GITHUB_OUTPUT);
  return { outputs, lines };
}

if (require.main === module) {
  main()
    .then(({ lines }) => process.stdout.write(`${lines.join("\n")}\n`))
    .catch((error) => {
      process.stdout.write(`::error title=select-model-credential::${error.message}\n`);
      process.exitCode = 1;
    });
}

module.exports = { HANDOFF_REASONS, leg, main, next, secretName, start };
