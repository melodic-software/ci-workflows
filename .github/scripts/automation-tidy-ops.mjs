import process from "node:process";

import { renderPrBriefing } from "#automation-core/presentation";
import { compareCodeUnits } from "#automation-core/types";

import {
  hasOpenLanePullRequest,
  listFilenames,
  publishLanePullRequest,
  readBaseBranch,
  splitTargets,
  writeJson,
} from "./automation-periodic-lane.mjs";
import {
  readLatestTrustedArtifactJson,
  sanitizeRecordedAt,
} from "./automation-simplify-checkpoint.mjs";
import { isPrivateRepoWithoutReadToken, withBoundedRetry } from "./automation-work-queue.mjs";

const COMPARE_MAX_FILES = 300;
const TIDY_STICKY_MARKER = "<!-- automation-tidy-code -->";
export const TIDY_WATERMARKS_ARTIFACT_NAME = "automation-tidy-watermarks";

function normalizeWatermarkEntries(rawList, nowMs) {
  if (!Array.isArray(rawList)) return [];
  const entries = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const area = typeof item.area === "string" ? item.area.trim() : "";
    if (!area) continue;
    const failedStreak =
      typeof item.failedStreak === "number" &&
      Number.isFinite(item.failedStreak) &&
      item.failedStreak >= 0
        ? Math.trunc(item.failedStreak)
        : 0;
    const lastTidyTimestampIso = sanitizeRecordedAt(item.lastTidyTimestampIso, nowMs);
    entries.push({ area, failedStreak, ...(lastTidyTimestampIso ? { lastTidyTimestampIso } : {}) });
  }
  return entries;
}

export async function readLatestTidyWatermarks({
  github,
  context,
  core,
  baseBranch = "main",
  now = () => Date.now(),
}) {
  const parsed = await readLatestTrustedArtifactJson({
    github,
    context,
    core,
    artifactName: TIDY_WATERMARKS_ARTIFACT_NAME,
    baseBranch,
  });
  if (!parsed) return [];
  return normalizeWatermarkEntries(parsed.watermarks, now());
}

function parseSelectedTargets(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return splitTargets(trimmed);
}

function mergeTidyWatermarks({
  priorWatermarks,
  selectedTargets,
  outcome,
  pushed,
  shouldPublish,
  nowIso,
}) {
  const byArea = new Map(priorWatermarks.map((entry) => [entry.area, entry]));
  const isFailure =
    outcome === "failed" || (outcome === "changes-proposed" && shouldPublish && !pushed);
  const isSuccess =
    outcome === "clean" || (outcome === "changes-proposed" && (!shouldPublish || pushed));

  if (!isFailure && !isSuccess) {
    return priorWatermarks;
  }
  for (const area of selectedTargets) {
    const prior = byArea.get(area);
    if (isFailure) {
      byArea.set(area, {
        area,
        failedStreak: (prior?.failedStreak ?? 0) + 1,
        ...(prior?.lastTidyTimestampIso
          ? { lastTidyTimestampIso: prior.lastTidyTimestampIso }
          : {}),
      });
    } else {
      byArea.set(area, { area, failedStreak: 0, lastTidyTimestampIso: nowIso });
    }
  }
  return [...byArea.values()].sort((a, b) => a.area.localeCompare(b.area));
}

/** Collect Loop 3 code-tidying target state across base/head SHAs and open tidy PRs. */
export async function prepareTidyContext({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const baseBranch = String(env.BASE_BRANCH || "main").trim() || "main";
  const baseSha = String(env.BASE_SHA || "").trim();
  let headSha = String(env.HEAD_SHA || "").trim();
  if (!headSha) {
    const branchRes = await withBoundedRetry(() =>
      github.rest.repos.getBranch({ ...context.repo, branch: baseBranch }),
    );
    headSha = String(branchRes.data?.commit?.sha || "").trim();
  }
  const changedFiles = [];
  if (
    baseSha &&
    headSha &&
    baseSha !== headSha &&
    typeof github.rest?.repos?.compareCommitsWithBasehead === "function"
  ) {
    try {
      const cmp = await withBoundedRetry(() =>
        github.rest.repos.compareCommitsWithBasehead({
          ...context.repo,
          basehead: `${baseSha}...${headSha}`,
          per_page: 100,
        }),
      );
      changedFiles.push(...listFilenames((cmp.data?.files || []).slice(0, COMPARE_MAX_FILES)));
    } catch (error) {
      core?.info?.(
        `Could not compare ${baseSha}...${headSha}; falling back to periodic areas: ${error?.message || error}`,
      );
    }
  }
  const privateBrokerless = await isPrivateRepoWithoutReadToken({ github, context, env });
  const hasOpenTidyPr = await hasOpenLanePullRequest({
    github,
    context,
    core,
    branch: "chore/tidy-code",
    privateBrokerless,
  });
  const watermarks = await readLatestTidyWatermarks({ github, context, core, baseBranch, now });
  const artifactName = `automation-tidy-context-${env.RUN_ID}-${env.RUN_ATTEMPT}`;
  writeJson(env.PLAN_PAYLOAD_FILE, {
    mode: "plan",
    baseBranch,
    baseSha,
    headSha,
    targets: splitTargets(env.TARGETS),
    scope: String(env.SCOPE || "").trim(),
    changedFiles: [...new Set(changedFiles)].sort(compareCodeUnits),
    watermarks,
    hasOpenTidyPr,
    contextFile: env.CONTEXT_FILE || "",
  });
  core.setOutput("head-sha", headSha);
  core.setOutput("base-branch", baseBranch);
  core.setOutput("target-branch", "chore/tidy-code");
  core.setOutput("artifact-name", artifactName);
}

export const TIDY_LANE = {
  publication: "chore/tidy-code PR creation",
  branch: "chore/tidy-code",
  title: "chore(tidy): clean up dead code and duplication",
  emptyBody: renderPrBriefing({
    noIssueReason: "periodic Loop 3 code tidying.",
    summaryLines: ["Removes dead code and duplication. The run wrote no description."],
    fixLines: ["See the diff of this pull request."],
    verificationLines: [],
  }),
  marker: TIDY_STICKY_MARKER,
};

async function writeWatermarks({ github, context, core, env, now }) {
  const selectedTargets = parseSelectedTargets(env.SELECTED_TARGETS);
  const outcome = String(env.TIDY_OUTCOME || "")
    .trim()
    .toLowerCase();
  const pushed = env.PUSHED === "true";
  const shouldPublish = env.TIDY_SHOULD_PUBLISH === "true";
  const isUnpushedDryRun =
    env.HAS_WRITE_TOKEN === "false" && outcome === "changes-proposed" && shouldPublish && !pushed;
  const isDiffRange = String(env.TIDY_MODE || "").trim() === "diff-range";
  const isJudged = selectedTargets.length > 0 && !isDiffRange && outcome !== "";
  if (!env.WATERMARKS_FILE || !isJudged || isUnpushedDryRun) return "";
  const baseBranch = readBaseBranch(env);
  const priorWatermarks = await readLatestTidyWatermarks({
    github,
    context,
    core,
    baseBranch,
    now,
  });
  const nowIso = new Date(now()).toISOString();
  const watermarks = mergeTidyWatermarks({
    priorWatermarks,
    selectedTargets,
    outcome,
    pushed,
    shouldPublish,
    nowIso,
  });
  writeJson(env.WATERMARKS_FILE, { baseBranch, recordedAt: nowIso, watermarks });
  return env.WATERMARKS_FILE;
}

/** Open/reuse `chore/tidy-code` pull request and post sticky `<!-- automation-tidy-code -->` update. */
export async function publishTidyResult({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const prNumber = await publishLanePullRequest({
    github,
    repo: context.repo,
    core,
    env,
    lane: TIDY_LANE,
  });
  const watermarksPath = await writeWatermarks({ github, context, core, env, now });
  core.setOutput("watermarks-path", watermarksPath);
  core.setOutput("pr-number", prNumber);
}
