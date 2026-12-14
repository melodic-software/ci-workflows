import fs from "node:fs";
import process from "node:process";
import { withBoundedRetry } from "./automation-work-queue.mjs";

const MAX_RUN_PAGES = 5;
const MAX_PR_PAGES = 5;
const PAGE_SIZE = 100;

function toStageId(run) {
  const pathStr = String(run?.path || "");
  const stem =
    pathStr
      .split("/")
      .pop()
      ?.replace(/\.ya?ml$/iu, "") || "";
  return (
    stem ||
    String(run?.name || "workflow")
      .toLowerCase()
      .replace(/\s+/gu, "-")
  );
}

function toSampleStatus(conclusion) {
  const normalized = String(conclusion || "")
    .trim()
    .toLowerCase();
  if (normalized === "success") return "pass";
  if (normalized === "skipped" || normalized === "neutral") return "skip";
  if (normalized === "action_required") return "hold";
  return "fail";
}

function durationBetweenMs(startIso, endIso) {
  const start = Date.parse(startIso || "");
  const end = Date.parse(endIso || "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return 0;
  return end - start;
}

/** Collect bounded workflow run and merged PR history within `LOOKBACK_DAYS` (zero LLM calls). */
export async function collectTelemetryRuns({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const nowMs = now();
  const parsedDays = Number.parseInt(String(env.LOOKBACK_DAYS || "14"), 10);
  const lookbackDays =
    Number.isInteger(parsedDays) && parsedDays > 0
      ? Math.min(90, parsedDays)
      : 14;
  const windowStartMs = nowMs - lookbackDays * 86_400_000;
  const windowStartIso = new Date(windowStartMs).toISOString();
  const windowEndIso = new Date(nowMs).toISOString();

  const samples = [];
  if (typeof github?.rest?.actions?.listWorkflowRunsForRepo === "function") {
    for (let page = 1; page <= MAX_RUN_PAGES; page += 1) {
      const res = await withBoundedRetry(() =>
        github.rest.actions.listWorkflowRunsForRepo({
          ...context.repo,
          per_page: PAGE_SIZE,
          page,
          created: `>=${windowStartIso.slice(0, 10)}`,
        }),
      );
      const runs = res?.data?.workflow_runs || [];
      for (const run of runs) {
        if (!run || String(run.status || "").toLowerCase() !== "completed") {
          continue;
        }
        const updatedMs = Date.parse(run.updated_at || run.created_at || "");
        if (Number.isFinite(updatedMs) && updatedMs < windowStartMs) continue;
        const durationMs = durationBetweenMs(
          run.run_started_at || run.created_at,
          run.updated_at,
        );
        const failureClass =
          String(run.conclusion || "").toLowerCase() === "timed_out"
            ? "timeout"
            : undefined;
        samples.push({
          runId: String(run.id),
          stageId: toStageId(run),
          status: toSampleStatus(run.conclusion),
          durationMs,
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          ...(failureClass ? { failureClass, stopReason: "timeout" } : {}),
          timestampIso: String(
            run.updated_at || run.created_at || windowEndIso,
          ),
        });
      }
      if (runs.length < PAGE_SIZE) break;
    }
  }

  if (typeof github?.rest?.pulls?.list === "function") {
    for (let page = 1; page <= MAX_PR_PAGES; page += 1) {
      const res = await withBoundedRetry(() =>
        github.rest.pulls.list({
          ...context.repo,
          state: "closed",
          sort: "updated",
          direction: "desc",
          per_page: PAGE_SIZE,
          page,
        }),
      );
      const prs = res?.data || [];
      let reachedOlder = false;
      for (const pr of prs) {
        const updatedMs = Date.parse(pr?.updated_at || "");
        if (Number.isFinite(updatedMs) && updatedMs < windowStartMs) {
          reachedOlder = true;
          continue;
        }
        if (!pr?.merged_at) continue;
        const mergedMs = Date.parse(pr.merged_at);
        if (!Number.isFinite(mergedMs) || mergedMs < windowStartMs) continue;
        samples.push({
          runId: `pr-${pr.number}`,
          stageId: "merge-pull-request",
          status: "pass",
          durationMs: 0,
          costUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          mergedDeployment: true,
          changeFailed: false,
          leadTimeMs: durationBetweenMs(pr.created_at, pr.merged_at),
          timestampIso: String(pr.merged_at),
        });
      }
      if (reachedOlder || prs.length < PAGE_SIZE) break;
    }
  }

  const outputFile = String(env.SUMMARY_OUTPUT_FILE || "").trim();
  const payload = {
    repository: `${context.repo.owner}/${context.repo.repo}`,
    lookbackDays,
    windowStartIso,
    windowEndIso,
    generatedAt: windowEndIso,
    samples,
    ...(outputFile ? { outputFile } : {}),
  };
  if (!env.PAYLOAD_FILE) {
    throw new Error("PAYLOAD_FILE is required.");
  }
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(payload), "utf8");
  core?.setOutput?.(
    "artifact-name",
    `telemetry-summary-${env.RUN_ID}-${env.RUN_ATTEMPT}`,
  );
}
