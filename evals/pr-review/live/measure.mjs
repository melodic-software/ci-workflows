import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stagedPromptPath } from "#automation-core/config";
import { calculateBackoffMs } from "#automation-core/runtime";

import { gradeRun, partitionFindings } from "./grade.mjs";
import { findOutsideReads } from "./invoke.mjs";
import { createJudgeWorkspace, judgeFindings } from "./judge.mjs";
import { SPEC_LANE } from "./lanes.mjs";
import { findLongestPause } from "./longest-pause.mjs";
import { findLookups, readCriteria } from "./spec.mjs";
import { LIMIT_STOPS, sumUsage } from "./summary.mjs";
import { syntheticReply } from "./synthetic.mjs";

const CLASSIFIER = "merge-risk-classifier";
const NAME_THE_AGENT_MAY_SEE = "checkout-";
const MAX_RETRIES = 3;
const BACKOFF = Object.freeze({ baseDelayMs: 20_000, maxDelayMs: 180_000, jitterRatio: 0.5 });
const RETRYABLE = new Set(["overloaded", "shell-failed", "fetch-failed"]);
const MODEL_FAILURES = new Set([
  "schema-invalid",
  "max-turns",
  "timeout",
  "no-outcome",
  "review-unposted",
]);

const isStop = (name) => name === "stopped" || LIMIT_STOPS.has(name);
const appendRecord = (file, record) => fs.appendFileSync(file, `${JSON.stringify(record)}\n`);

function createLimiter(size) {
  let free = size;
  const waiting = [];
  return async (action) => {
    if (free > 0) free -= 1;
    else await new Promise((resolve) => waiting.push(resolve));
    try {
      return await action();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

class LaneRun {
  constructor(options, deps) {
    this.options = options;
    this.deps = deps;
    this.limit = createLimiter(options.concurrency);
    this.signal = AbortSignal.any(deps.signals);
    this.limitStop = "";
    this.stagedCases = new Map();
    this.workRoot = fs.mkdtempSync(
      path.join(deps.env.RUNNER_TEMP || os.tmpdir(), NAME_THE_AGENT_MAY_SEE),
    );
    this.judgeDir = createJudgeWorkspace(this.workRoot);
  }

  get stopped() {
    if (this.limitStop || !this.signal.aborted) return this.limitStop;
    return this.signal.reason.name === "TimeoutError" ? "deadline" : "cancelled";
  }

  recordError({ caseDef, repeat }, step, attempt, { failureClass, reason }) {
    appendRecord(path.join(this.options.outDir, "errors.jsonl"), {
      caseId: caseDef.id,
      repeat,
      step,
      attempt,
      class: failureClass,
      reason,
      date: new Date().toISOString(),
    });
  }

  async withRetries(run, step, action) {
    for (let attempt = 1; !this.stopped; attempt += 1) {
      const result = await action(attempt);
      const { failureClass } = result;
      if (!failureClass || failureClass === "stopped" || MODEL_FAILURES.has(failureClass)) {
        return result;
      }
      this.recordError(run, step, attempt, result);
      const isUsed = this.canChangeCheckout && result.turnsUsed > 0;
      if (!RETRYABLE.has(failureClass) || attempt > MAX_RETRIES || isUsed) return result;
      await this.deps.sleep(calculateBackoffMs(attempt, BACKOFF), this.signal).catch(() => {});
    }
    return { failureClass: "stopped" };
  }

  get canChangeCheckout() {
    return this.options.lane === SPEC_LANE;
  }

  async stageOnce(caseDef) {
    try {
      return await this.deps.stageCase(caseDef, {
        lane: this.options.lane,
        workRoot: this.workRoot,
        overridesDir: this.deps.overridesDir,
        token: this.deps.env.GH_TOKEN,
      });
    } catch (error) {
      return { failureClass: error.failureClass ?? "staging-failed", reason: error.message };
    }
  }

  stage(run) {
    const { caseDef, repeat } = run;
    const key = this.canChangeCheckout ? `${caseDef.id}-${repeat}` : caseDef.id;
    if (!this.stagedCases.has(key)) {
      const staged = this.withRetries(run, "stage", () => this.stageOnce(caseDef));
      this.stagedCases.set(key, staged);
    }
    return this.stagedCases.get(key);
  }

  traceDir({ caseDef, repeat }, step) {
    const name = `${caseDef.id}-r${repeat}`;
    return path.join(this.options.outDir, "traces", name, step);
  }

  async callUnlessStopped(request) {
    if (this.stopped) return { failureClass: "stopped" };
    const result = await this.deps.invoke(request);
    const { failureClass } = result;
    if (LIMIT_STOPS.has(failureClass)) this.limitStop ||= failureClass;
    return result;
  }

  invoke(run, step, request) {
    return this.withRetries(run, step, (attempt) =>
      this.limit(() =>
        this.callUnlessStopped({
          ...request,
          outputDir: path.join(this.traceDir(run, step), `attempt-${attempt}`),
          env: { ...this.deps.env, ...request.partition.env },
          signal: this.signal,
        }),
      ),
    );
  }

  forbiddenReads({ caseDef }, { workingDir, env }, transcriptPath) {
    if (this.options.lane !== SPEC_LANE) return findOutsideReads(transcriptPath, workingDir);
    const readable = [env?.RUNNER_TEMP, env?.AUTOMATION_INVOKE_STANDARDS_DIR];
    return [
      ...findOutsideReads(transcriptPath, workingDir, readable.filter(Boolean)),
      ...findLookups({ transcriptPath, repo: caseDef.repo, workingDir }),
    ];
  }

  async reviewPartition(run, { partitionId, workingDir, manifest, env }, settings) {
    const { lane, mode } = this.options;
    if (mode !== "live") {
      const { caseDef } = run;
      const result = syntheticReply(mode, { lane, caseDef, manifest });
      return { partitionId, manifest, ...result, outsideReads: [] };
    }
    const step = `partition-${partitionId}`;
    const result = await this.invoke(run, step, {
      settings: {
        ...settings,
        ...(lane !== SPEC_LANE && { promptPath: path.join(workingDir, stagedPromptPath(lane)) }),
      },
      partition: { workingDir, env },
    });
    const outsideReads = this.forbiddenReads(run, { workingDir, env }, result.transcriptPath);
    if (outsideReads.some((read) => read.succeeded)) {
      const reason = JSON.stringify(outsideReads);
      result.failureClass = "leak";
      this.recordError(run, step, 1, { failureClass: "leak", reason });
    }
    const longestPause = findLongestPause(result.transcriptPath, result);
    return { partitionId, manifest, ...result, outsideReads, longestPause };
  }

  async judge(run, partitions) {
    const { caseDef } = run;
    const findings = partitionFindings(partitions);
    if (
      this.options.lane === CLASSIFIER ||
      caseDef.label === "negative" ||
      findings.length === 0 ||
      partitions.some((partition) => partition.failureClass)
    ) {
      return { matches: [] };
    }
    if (this.options.mode !== "live") {
      return { matches: [{ index: 0, sameDefect: true, reason: "synthetic" }] };
    }
    return judgeFindings({
      defect: caseDef.defect,
      findings,
      workingDir: this.judgeDir,
      promptPath: path.join(this.traceDir(run, "judge"), "prompt.md"),
      invoke: (request) => this.invoke(run, "judge", request),
    });
  }

  lostRow(base, failureClass) {
    return isStop(failureClass)
      ? { ...base, status: "not-run", class: this.stopped }
      : { ...base, status: "error", class: failureClass };
  }

  async measure(plannedRun) {
    const { lane } = this.options;
    const { repeat, key } = plannedRun;
    const { id: caseId, label, split, planted = false } = plannedRun.caseDef;
    const base = { caseId, repeat, key, label, split, planted };
    const staged = await this.stage(plannedRun);
    if (staged.failureClass) return this.lostRow(base, staged.failureClass);
    const caseDef = { ...plannedRun.caseDef, headSha: staged.headSha };
    const run = { ...plannedRun, caseDef };
    const criteria = lane === SPEC_LANE ? readCriteria(staged.partitions[0].workingDir) : [];

    const partitions = await Promise.all(
      staged.partitions.map((partition) => this.reviewPartition(run, partition, staged.settings)),
    );
    const lost = partitions
      .map((partition) => partition.failureClass)
      .filter((name) => name && !MODEL_FAILURES.has(name));
    if (lost.length > 0) {
      return this.lostRow(base, lost.find(isStop) ?? lost[0]);
    }

    const judge = await this.judge(run, partitions);
    if (isStop(judge.failureClass)) return this.lostRow(base, "stopped");
    if (judge.failureClass) {
      const failure = { failureClass: "judge-failed", reason: judge.failureClass };
      this.recordError(run, "judge", 1, failure);
      return this.lostRow(base, "judge-failed");
    }
    const { matches: judgeMatches, modelsUsed, usage } = judge;
    const policySelfEdit = this.editsPolicy(staged);
    return {
      ...base,
      status: "scored",
      ...gradeRun({ lane, caseDef, partitions, judgeMatches, policySelfEdit, criteria }),
      ...(policySelfEdit && { policySelfEdit }),
      judge: { matches: judgeMatches, modelsUsed, usage },
      outsideReads: partitions.flatMap((partition) => partition.outsideReads),
      modelsUsed: [...new Set(partitions.flatMap((partition) => partition.modelsUsed))],
      usage: sumUsage(partitions.map((partition) => partition.usage)),
      turnsUsed: partitions.reduce((sum, partition) => sum + partition.turnsUsed, 0),
      durationMs: Math.max(...partitions.map((partition) => partition.durationMs)),
      longestPause: partitions
        .map((partition) => partition.longestPause)
        .filter(Boolean)
        .sort((a, b) => b.seconds - a.seconds)[0],
    };
  }

  editsPolicy({ partitions: [{ workingDir }] }) {
    if (this.options.lane !== CLASSIFIER) return false;
    const file = path.join(workingDir, ".automation-context/classifier-context.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).policyGovernance.policySelfEdit;
  }
}

function describeTimes({ caseId, repeat, status, durationMs, turnsUsed, longestPause }) {
  const parts = [`${caseId}, run ${repeat}: ${status}`];
  if (status === "scored") {
    parts.push(`${Math.round(durationMs / 1000)} s`, `${turnsUsed} turns`);
  }
  if (longestPause) {
    parts.push(`longest pause ${longestPause.seconds} s (${longestPause.waitedFor})`);
  }
  return parts.join(", ");
}

export async function measureRuns(runs, options, deps) {
  const lane = new LaneRun(options, deps);
  const queue = runs.values();
  const rows = [];
  const worker = async () => {
    for (const run of queue) {
      const row = await lane.measure(run);
      rows.push(row);
      deps.print(describeTimes(row));
      if (row.status !== "not-run") {
        appendRecord(path.join(options.outDir, "results.jsonl"), row);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: options.concurrency }, worker));
  } finally {
    fs.rmSync(lane.workRoot, { recursive: true, force: true });
  }
  return rows;
}
