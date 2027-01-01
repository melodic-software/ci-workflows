import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { compileSchemaFromFile, writeGithubOutputs } from "#automation-core/runtime";

import { readBaseline } from "./baseline.mjs";
import { readLaneCases } from "./cases.mjs";
import { ALL_LANES, LANES, SPEC_LANE } from "./lanes.mjs";
import { findLanesThatStartDifferently } from "./start.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const BASELINE_DIR = "evals/pr-review/baseline";
const SCHEMA_FILE = "schemas/v1/live-review-eval.schema.json";
const BASE_OF_MERGE_COMMIT = "HEAD^1";
const DEFAULT_REPS = 3;
const SPEC_REPS = 1;
const MAX_REPS = 5;

export const MONTHLY_CRON = "41 7 1 * *";

export function loadBaselines(dir = path.join(ROOT, BASELINE_DIR)) {
  const validate = compileSchemaFromFile(path.join(ROOT, SCHEMA_FILE));
  const baselines = {};
  for (const lane of LANES) {
    const file = path.join(dir, `${lane}.json`);
    if (!fs.existsSync(file)) continue;
    const baseline = readBaseline(file);
    if (!validate(baseline)) {
      throw new Error(`Baseline ${file} breaks ${SCHEMA_FILE}: ${JSON.stringify(validate.errors)}`);
    }
    if (baseline.lane !== lane || baseline.mode !== "live") {
      throw new Error(
        `Baseline ${file} must be a live summary of lane ${lane}; got ${baseline.mode} ${baseline.lane}`,
      );
    }
    if (baseline.trialOverrides) {
      throw new Error(`Baseline ${file} comes from a run with trial review sections`);
    }
    baselines[lane] = baseline;
  }
  return baselines;
}

function parseReps(text) {
  if (!text) return undefined;
  if (/^\d+$/u.test(text) && Number(text) >= 1 && Number(text) <= MAX_REPS) {
    return Number(text);
  }
  throw new Error(`reps must be a whole number from 1 to ${MAX_REPS}; got "${text}"`);
}

const caseIds = (lane) => readLaneCases(lane).map(({ id }) => id);

function planDispatch({ lanes: requested, reps, cases }) {
  if (!["none", "all", ...ALL_LANES].includes(requested)) {
    throw new Error(`Unknown lane "${requested}"`);
  }
  const lanes = requested === "all" ? LANES : ALL_LANES.filter((lane) => lane === requested);
  const wanted = cases
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  const repsAsked = parseReps(reps);
  const plan = lanes.map((lane) => ({
    lane,
    reps: repsAsked,
    cases: caseIds(lane).filter((id) => wanted.includes(id)),
  }));
  const found = plan.flatMap((row) => row.cases);
  const unknown = wanted.filter((id) => !found.includes(id));
  if (lanes.length > 0 && unknown.length > 0) {
    throw new Error(`No selected lane has these cases: ${unknown.join(", ")}`);
  }
  return wanted.length > 0 ? plan.filter((row) => row.cases.length > 0) : plan;
}

export function planLanes({
  event,
  disabled,
  schedule = "",
  sameRepository = false,
  request = { lanes: "none", reps: "", cases: "" },
  changedLanes = [],
  baselines = {},
}) {
  if (disabled !== "false") return [];
  const withBaseline = LANES.filter((lane) => baselines[lane]);
  let plan = [];
  if (event === "workflow_dispatch") {
    plan = planDispatch(request);
  } else if (event === "schedule" && schedule === MONTHLY_CRON) {
    plan = withBaseline.map((lane) => ({ lane }));
  } else if (event === "pull_request" && sameRepository) {
    plan = withBaseline.filter((lane) => changedLanes.includes(lane)).map((lane) => ({ lane }));
  }
  return plan.map(({ lane, reps, cases = [] }) => ({
    lane,
    reps: reps ?? baselines[lane]?.reps ?? (lane === SPEC_LANE ? SPEC_REPS : DEFAULT_REPS),
    cases: cases.join(","),
    baseline: baselines[lane] ? `${BASELINE_DIR}/${lane}.json` : "",
  }));
}

async function main(env = process.env) {
  const event = env.GITHUB_EVENT_NAME;
  const disabled = env.EVALS_DISABLED;
  const sameRepository = env.HEAD_REPOSITORY === env.GITHUB_REPOSITORY;
  const mayRun = event === "pull_request" && disabled === "false" && sameRepository;
  const changedLanes = mayRun
    ? await findLanesThatStartDifferently(BASE_OF_MERGE_COMMIT, LANES)
    : [];
  const lanes = planLanes({
    event,
    disabled,
    schedule: env.EVENT_SCHEDULE,
    sameRepository,
    request: {
      lanes: env.LIVE_LANES || "none",
      reps: env.LIVE_REPS ?? "",
      cases: env.LIVE_CASES ?? "",
    },
    changedLanes,
    baselines: loadBaselines(),
  });
  process.stdout.write(`Live review eval lanes: ${JSON.stringify(lanes)}\n`);
  writeGithubOutputs({ lanes: JSON.stringify(lanes) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
