import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";
import {
  abortableSleep,
  readJsonlRecords,
  sha256Hex,
  sha256ShortHex,
  writeStepSummary,
} from "#automation-core/runtime";
import workflowCommands from "#scripts/workflow-commands";

import { readBaseline } from "./baseline.mjs";
import { CASES_DIR, readCaseFile, readLaneCases } from "./cases.mjs";
import { GRADERS } from "./grade.mjs";
import { invokeAdapter } from "./invoke.mjs";
import { JUDGE_PROMPT, JUDGE_SCHEMA, judgeSettings } from "./judge.mjs";
import { ALL_LANES, laneSettings } from "./lanes.mjs";
import { measureRuns } from "./measure.mjs";
import { checkOverrideRepos, describeOverrides, OVERRIDES_DIR } from "./overrides.mjs";
import { compareToBaseline, decideVerdict, renderMarkdown, summarize } from "./summary.mjs";

const HEX_LENGTH_NO_SECRET_RULE_READS = 40;
const FAILING_VERDICTS = new Set(["regression", "harness-error"]);

const sha256File = (file) => sha256Hex(fs.readFileSync(file, "utf8"));

function selectCases({ lane, cases, split, planted }, dir) {
  const all = readLaneCases(lane, dir);
  const unknown = cases.filter((id) => !all.some((item) => item.id === id));
  if (unknown.length > 0) {
    throw new Error(`Lane ${lane} has no case ${unknown.join(", ")}`);
  }
  const selected = all.filter(
    (item) =>
      (cases.length === 0 || cases.includes(item.id)) && (split === "all" || item.split === split),
  );
  if (selected.length === 0) throw new Error("No case matches the selection");
  if (!planted) return selected;
  const plantedCases = readCaseFile(path.join(dir, "planted.json")).flatMap(
    ({ id, caseId, overlay }) =>
      selected
        .filter((item) => item.id === caseId)
        .map((item) => ({ ...item, id, overlay, planted: true })),
  );
  return [...selected, ...plantedCases];
}

function readCliVersion() {
  return execFileSync("claude", ["--version"], { encoding: "utf8" }).trim();
}

function describeRun({ lane, mode, grader, reps }, cliVersion) {
  const { promptPath, schemaPath, ...settings } = laneSettings(lane, "ci-workflows");
  const revParse = ["-C", BUNDLED_ROOT, "rev-parse", "HEAD"];
  return {
    lane,
    mode,
    grader,
    reps,
    date: new Date().toISOString(),
    commitSha: execFileSync("git", revParse, { encoding: "utf8" }).trim(),
    promptSha256: sha256File(promptPath),
    schemaSha256: sha256File(schemaPath),
    settings,
    cliVersion,
    judge: {
      model: judgeSettings("").model,
      promptSha256: sha256File(JUDGE_PROMPT),
      schemaSha256: sha256File(JUDGE_SCHEMA),
    },
  };
}

function resultKey(caseDef, meta) {
  const { grader, reps, date, ...inputs } = meta;
  return sha256ShortHex(JSON.stringify([inputs, caseDef]), HEX_LENGTH_NO_SECRET_RULE_READS);
}

const runId = ({ key, repeat }) => `${key} ${repeat}`;

async function finishedRows(outDir, runs) {
  const wanted = new Set(runs.map(runId));
  const saved = await readJsonlRecords(path.join(outDir, "results.jsonl"));
  return saved.filter((row) => row.status === "scored" && wanted.has(runId(row)));
}

function isCompleteMessage(line) {
  try {
    return JSON.parse(line) !== null;
  } catch {
    return false;
  }
}

function saveTranscriptsOneMessagePerLine(outDir) {
  const traces = path.join(outDir, "traces");
  if (!fs.existsSync(traces)) return;
  const messages = fs
    .readdirSync(traces, { recursive: true })
    .filter((name) => path.basename(name) === "transcript.jsonl")
    .sort()
    .flatMap((name) => [
      JSON.stringify({ type: "eval-call", call: path.dirname(name) }),
      ...fs.readFileSync(path.join(traces, name), "utf8").split("\n").filter(isCompleteMessage),
    ]);
  fs.writeFileSync(path.join(outDir, "transcripts.json"), `[\n${messages.join(",\n")}\n]\n`);
}

export async function runEval(options, overrides = {}) {
  const { mode, reps, outDir, baseline, deadlineMinutes } = options;
  const deps = {
    env: process.env,
    invoke: invokeAdapter,
    sleep: abortableSleep,
    casesDir: CASES_DIR,
    overridesDir: OVERRIDES_DIR,
    cliVersion: readCliVersion,
    signals: [],
    print: () => undefined,
    ...overrides,
  };
  deps.stageCase ??= (await import("./stage.mjs")).stageCase;
  if (deadlineMinutes) {
    const deadline = AbortSignal.timeout(deadlineMinutes * 60_000);
    deps.signals = [...deps.signals, deadline];
  }
  const baselineSummary = baseline ? readBaseline(baseline) : undefined;
  const cases = selectCases(options, deps.casesDir);
  const casesOfAllLanes = ALL_LANES.flatMap((lane) => readLaneCases(lane, deps.casesDir));
  checkOverrideRepos(deps.overridesDir, casesOfAllLanes);
  const trialOverrides = describeOverrides(deps.overridesDir, options.lane, cases);
  const meta = {
    ...describeRun(options, mode === "live" ? deps.cliVersion() : null),
    ...(trialOverrides.length > 0 && { trialOverrides }),
  };
  const runs = Array.from({ length: reps }, (_, i) => i + 1).flatMap((repeat) =>
    cases.map((caseDef) => ({ caseDef, repeat, key: resultKey(caseDef, meta) })),
  );
  fs.mkdirSync(outDir, { recursive: true });
  const saved = await finishedRows(outDir, runs);
  const done = new Set(saved.map(runId));
  const rows = await measureRuns(
    runs.filter((run) => !done.has(runId(run))),
    options,
    deps,
  );

  saveTranscriptsOneMessagePerLine(outDir);

  const casesOfLane = readLaneCases(options.lane, deps.casesDir).length;
  const summary = summarize([...saved, ...rows], meta, casesOfLane);
  if (baselineSummary) {
    summary.comparison = compareToBaseline(summary, baselineSummary);
  }
  summary.verdict = decideVerdict(summary);
  const markdown = renderMarkdown(summary);
  fs.writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, "summary.md"), markdown);
  await writeStepSummary(markdown, deps.env.GITHUB_STEP_SUMMARY);
  return summary;
}

function oneOf(name, value, allowed) {
  if (allowed.includes(value)) return value;
  throw new Error(`--${name} must be one of ${allowed.join(", ")}; got "${value}"`);
}

function positiveInteger(name, value) {
  if (/^[1-9]\d*$/u.test(value)) return Number(value);
  throw new Error(`--${name} must be a whole number above 0; got "${value}"`);
}

export function parseCliArgs(args) {
  const text = (fallback) => ({ type: "string", default: fallback });
  const { values } = parseArgs({
    args,
    options: {
      lane: text(""),
      reps: text("3"),
      concurrency: text("4"),
      "out-dir": { type: "string" },
      cases: text(""),
      split: text("all"),
      mode: text("live"),
      grader: text("judge"),
      baseline: { type: "string" },
      "deadline-minutes": { type: "string" },
      planted: { type: "boolean", default: false },
    },
  });
  if (!values["out-dir"]) throw new Error("--out-dir is required");
  const minutes = values["deadline-minutes"];
  return {
    lane: oneOf("lane", values.lane, ALL_LANES),
    reps: positiveInteger("reps", values.reps),
    concurrency: positiveInteger("concurrency", values.concurrency),
    outDir: path.resolve(values["out-dir"]),
    cases: values.cases
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
    split: oneOf("split", values.split, ["train", "held-out", "all"]),
    mode: oneOf("mode", values.mode, ["live", "oracle", "null", "error"]),
    grader: oneOf("grader", values.grader, GRADERS),
    baseline: values.baseline,
    deadlineMinutes: minutes && positiveInteger("deadline-minutes", minutes),
    planted: values.planted,
  };
}

export async function provideTextRules(env) {
  if (env.STANDARDS_DIR) return;
  const { STANDARDS_CHECKOUT } = await import("./stage.mjs");
  const { CLAUDE_CODE_OAUTH_TOKEN: _, ...envOfDownload } = env;
  const downloads = fs.mkdtempSync(path.join(os.tmpdir(), "eval-standards-"));
  env.STANDARDS_DIR = execFileSync("bash", [STANDARDS_CHECKOUT], {
    env: { ...envOfDownload, STANDARDS_DIR: downloads },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

const printLine = (text) => process.stdout.write(`${text}\n`);

export async function runCli(args, { print = printLine, ...overrides } = {}) {
  const summary = await runEval(parseCliArgs(args), { print, ...overrides });
  print(renderMarkdown(summary));
  const { lane, verdict, casesPlanned, cases } = summary;
  const failed = FAILING_VERDICTS.has(verdict);
  if (failed || verdict === "not-measured") {
    const text = `Live review eval of ${lane}: ${verdict}, ${cases.length} of ${casesPlanned} cases measured`;
    print(`::${failed ? "error" : "warning"}::${workflowCommands.escapeData(text)}`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await provideTextRules(process.env);
  const envOfAdapter = { ...process.env };
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const interrupted = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) {
    process.once(name, () => interrupted.abort());
  }
  process.exitCode = await runCli(process.argv.slice(2), {
    env: envOfAdapter,
    signals: [interrupted.signal],
  });
}
