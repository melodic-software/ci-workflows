import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { createRequest } from "#actions/resolve-pr-review-trigger/resolve.mjs";
import { compileSchemaFromFile, writeGithubOutputs } from "#automation-core/runtime";
import { PR_LABELS } from "#automation-core/work-tracking";

import { readBaseline } from "./baseline.mjs";
import { readLaneCases } from "./cases.mjs";
import { ALL_LANES, LANES, SPEC_LANE } from "./lanes.mjs";
import { findLanesThatStartDifferently } from "./start.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const BASELINE_DIR = "evals/pr-review/baseline";
const SCHEMA_FILE = "schemas/v1/live-review-eval.schema.json";
const WORKFLOW_FILE = "maintenance-run-review-evals.yml";
const BASE_OF_MERGE_COMMIT = "HEAD^1";
const DEFAULT_REPS = 3;
const SPEC_REPS = 1;
const MAX_REPS = 5;
const WITHOUT_RESULT = new Set(["cancelled", "skipped"]);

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

export const liveJobName = (lane) => `Run Live Review Evals (${lane})`;

function findHold({ state, draft, labels }) {
  if (state !== "open") return "is not open";
  if (draft) return "is a draft";
  const isHeld = labels.some(({ name }) => name === PR_LABELS.NEEDS_HUMAN);
  return isHeld ? `has the label ${PR_LABELS.NEEDS_HUMAN}` : "";
}

async function findStartedLanes({ readJson, headSha }) {
  const query = `event=pull_request&head_sha=${headSha}&per_page=100`;
  const { workflow_runs: runs } = await readJson(
    `actions/workflows/${WORKFLOW_FILE}/runs?${query}`,
  );
  const answers = await Promise.all(
    runs.map(({ id }) => readJson(`actions/runs/${id}/jobs?filter=all&per_page=100`)),
  );
  const started = answers
    .flatMap(({ jobs }) => jobs)
    .filter(({ conclusion }) => !WITHOUT_RESULT.has(conclusion))
    .map(({ name }) => name);
  return LANES.filter((lane) => started.includes(liveJobName(lane)));
}

async function findLanesToMeasure(env, { request, findChangedLanes }) {
  const readJson = async (resource) =>
    (await request(`/repos/${env.GITHUB_REPOSITORY}/${resource}`)).json();
  const hold = findHold(await readJson(`pulls/${env.PULL_NUMBER}`));
  if (hold) {
    process.stdout.write(`::notice::No live review eval: the pull request ${hold}.\n`);
    return [];
  }
  const started = await findStartedLanes({ readJson, headSha: env.HEAD_SHA });
  const changed = await findChangedLanes();
  return changed.filter((lane) => !started.includes(lane));
}

export async function selectLanes(env, { request, findChangedLanes, baselines }) {
  const event = env.GITHUB_EVENT_NAME;
  const disabled = env.EVALS_DISABLED;
  const sameRepository = env.HEAD_REPOSITORY === env.GITHUB_REPOSITORY;
  const mayRun = event === "pull_request" && disabled === "false" && sameRepository;
  const changedLanes = mayRun ? await findLanesToMeasure(env, { request, findChangedLanes }) : [];
  return planLanes({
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
    baselines,
  });
}

async function main(env = process.env) {
  const lanes = await selectLanes(env, {
    request: createRequest({ apiUrl: env.GITHUB_API_URL, token: env.GH_TOKEN }),
    findChangedLanes: () => findLanesThatStartDifferently(BASE_OF_MERGE_COMMIT, LANES),
    baselines: loadBaselines(),
  });
  process.stdout.write(`Live review eval lanes: ${JSON.stringify(lanes)}\n`);
  writeGithubOutputs({ lanes: JSON.stringify(lanes) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
