import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { compileSchemaFromFile, writeGithubOutputs } from "#automation-core/runtime";

import { caseFiles, readLaneCases } from "./cases.mjs";
import { LANES, laneSettings } from "./lanes.mjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const BASELINE_DIR = "evals/pr-review/baseline";
const SCHEMA_FILE = "schemas/v1/live-review-eval.schema.json";
const LANES_FILE = "evals/pr-review/live/lanes.mjs";
const ROUTING_FILES = [
  "packages/automation-core/src/shared/configuration/defaults-routing.ts",
  ".github/actions/run-automation-core/levels.json",
];
const DEFAULT_REPS = 3;
const MAX_REPS = 5;

export const WEEKLY_CRON = "41 7 * * 1";

const repoRelative = (file) => path.relative(ROOT, path.resolve(ROOT, file));

export function loadBaselines(dir = path.join(ROOT, BASELINE_DIR)) {
  const validate = compileSchemaFromFile(path.join(ROOT, SCHEMA_FILE));
  const baselines = {};
  for (const lane of LANES) {
    const file = path.join(dir, `${lane}.json`);
    if (!fs.existsSync(file)) continue;
    const baseline = JSON.parse(fs.readFileSync(file, "utf8"));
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

function settingsDiffer(lane, baseline) {
  const now = laneSettings(lane, "ci-workflows");
  return ["model", "effort", "maxTurns"].some((key) => now[key] !== baseline.settings[key]);
}

function changedByPullRequest(lane, baseline, changedFiles) {
  const { promptPath, schemaPath } = laneSettings(lane, "ci-workflows");
  const own = [promptPath, schemaPath, LANES_FILE, ...caseFiles(lane)].map(repoRelative);
  if (own.some((file) => changedFiles.includes(file))) return true;
  return (
    ROUTING_FILES.some((file) => changedFiles.includes(file)) && settingsDiffer(lane, baseline)
  );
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
  if (!["none", "all", ...LANES].includes(requested)) {
    throw new Error(`Unknown lane "${requested}"`);
  }
  const lanes = LANES.filter((lane) => ["all", lane].includes(requested));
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
  changedFiles = [],
  baselines = {},
}) {
  if (disabled !== "false") return [];
  const withBaseline = LANES.filter((lane) => baselines[lane]);
  let plan = [];
  if (event === "workflow_dispatch") {
    plan = planDispatch(request);
  } else if (event === "schedule" && schedule === WEEKLY_CRON) {
    plan = withBaseline.map((lane) => ({ lane }));
  } else if (event === "pull_request" && sameRepository) {
    plan = withBaseline
      .filter((lane) => changedByPullRequest(lane, baselines[lane], changedFiles))
      .map((lane) => ({ lane }));
  }
  return plan.map(({ lane, reps, cases = [] }) => ({
    lane,
    reps: reps ?? baselines[lane]?.reps ?? DEFAULT_REPS,
    cases: cases.join(","),
    baseline: baselines[lane] ? `${BASELINE_DIR}/${lane}.json` : "",
  }));
}

function mergeCommitFiles() {
  return execFileSync(
    "git",
    ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", "HEAD^1", "HEAD"],
    { cwd: ROOT, encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);
}

function main(env = process.env) {
  const event = env.GITHUB_EVENT_NAME;
  const lanes = planLanes({
    event,
    disabled: env.EVALS_DISABLED,
    schedule: env.EVENT_SCHEDULE,
    sameRepository: env.HEAD_REPOSITORY === env.GITHUB_REPOSITORY,
    request: {
      lanes: env.LIVE_LANES || "none",
      reps: env.LIVE_REPS ?? "",
      cases: env.LIVE_CASES ?? "",
    },
    changedFiles: event === "pull_request" ? mergeCommitFiles() : [],
    baselines: loadBaselines(),
  });
  process.stdout.write(`Live review eval lanes: ${JSON.stringify(lanes)}\n`);
  writeGithubOutputs({ lanes: JSON.stringify(lanes) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
