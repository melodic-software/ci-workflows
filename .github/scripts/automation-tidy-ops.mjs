import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  readLatestTrustedArtifactJson,
  sanitizeRecordedAt,
} from "./automation-simplify-checkpoint.mjs";
import { isTrustedBotComment } from "./automation-work-markers.mjs";
import {
  isPrivateRepoWithoutReadToken,
  withBoundedRetry,
} from "./automation-work-queue.mjs";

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
    const lastTidyTimestampIso = sanitizeRecordedAt(
      item.lastTidyTimestampIso,
      nowMs,
    );
    entries.push({
      area,
      failedStreak,
      ...(lastTidyTimestampIso ? { lastTidyTimestampIso } : {}),
    });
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
        return parsed
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(Boolean);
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
    outcome === "failed" ||
    (outcome === "changes-proposed" && shouldPublish && !pushed);
  const isSuccess =
    outcome === "clean" ||
    (outcome === "changes-proposed" && (!shouldPublish || pushed));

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
      byArea.set(area, {
        area,
        failedStreak: 0,
        lastTidyTimestampIso: nowIso,
      });
    }
  }
  return [...byArea.values()].sort((a, b) => a.area.localeCompare(b.area));
}

function splitTargets(raw) {
  return String(raw || "")
    .split(/[\r\n,]+/u)
    .map((v) => v.trim())
    .filter(Boolean);
}

function writeJson(file, value) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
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
      for (const file of (cmp.data?.files || []).slice(0, COMPARE_MAX_FILES)) {
        if (typeof file?.filename === "string" && file.filename !== "") {
          changedFiles.push(file.filename);
        }
      }
    } catch (error) {
      core?.info?.(
        `Could not compare ${baseSha}...${headSha}; falling back to periodic areas: ${error?.message || error}`,
      );
    }
  }
  const privateBrokerless = await isPrivateRepoWithoutReadToken({
    github,
    context,
    env,
  });
  let hasOpenTidyPr = false;
  if (privateBrokerless) {
    core?.info?.(
      "Skipping open chore/tidy-code PR check on private repository because OIDC broker inputs were omitted (workflow permissions omit pull-requests: read).",
    );
  } else {
    const openPrs = await withBoundedRetry(() =>
      github.rest.pulls.list({
        ...context.repo,
        state: "open",
        head: `${context.repo.owner}:chore/tidy-code`,
        per_page: 1,
      }),
    );
    hasOpenTidyPr = openPrs.data.length > 0;
  }
  const watermarks = await readLatestTidyWatermarks({
    github,
    context,
    core,
    baseBranch,
    now,
  });
  const artifactName = `automation-tidy-context-${env.RUN_ID}-${env.RUN_ATTEMPT}`;
  writeJson(env.PLAN_PAYLOAD_FILE, {
    mode: "plan",
    baseBranch,
    baseSha,
    headSha,
    targets: splitTargets(env.TARGETS),
    scope: String(env.SCOPE || "").trim(),
    changedFiles: [...new Set(changedFiles)].sort(),
    watermarks,
    hasOpenTidyPr,
    contextFile: env.CONTEXT_FILE || "",
  });
  core.setOutput("head-sha", headSha);
  core.setOutput("base-branch", baseBranch);
  core.setOutput("target-branch", "chore/tidy-code");
  core.setOutput("artifact-name", artifactName);
}

/** Open/reuse `chore/tidy-code` pull request and post sticky `<!-- automation-tidy-code -->` update. */
export async function publishTidyResult({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const pushed = env.PUSHED === "true";
  const canPublishWithToken = env.HAS_WRITE_TOKEN !== "false";
  const branch = String(env.TARGET_BRANCH || "chore/tidy-code").trim();
  const baseBranch = String(env.BASE_BRANCH || "main").trim() || "main";
  const body =
    env.PR_BODY_FILE && fs.existsSync(env.PR_BODY_FILE)
      ? fs.readFileSync(env.PR_BODY_FILE, "utf8")
      : "";
  const sticky =
    env.STICKY_COMMENT_FILE && fs.existsSync(env.STICKY_COMMENT_FILE)
      ? fs.readFileSync(env.STICKY_COMMENT_FILE, "utf8")
      : "";

  let prNumber = "";
  if (!canPublishWithToken) {
    core?.info?.(
      "Skipping chore/tidy-code PR creation and sticky comment publication because OIDC broker inputs were omitted (workflow permissions are read-only contents: read).",
    );
  } else {
    if (pushed && branch) {
      const existing = await withBoundedRetry(() =>
        github.rest.pulls.list({
          ...context.repo,
          head: `${context.repo.owner}:${branch}`,
          state: "open",
          per_page: 1,
        }),
      );
      if (existing.data.length > 0) {
        prNumber = String(existing.data[0].number);
      } else {
        const created = await withBoundedRetry(() =>
          github.rest.pulls.create({
            ...context.repo,
            title: "chore(tidy): clean up dead code and duplication",
            head: branch,
            base: baseBranch,
            body: body || "No related issue: periodic Loop 3 code tidying.",
          }),
        );
        prNumber = String(created.data.number);
      }
    }
    if (prNumber && sticky) {
      const comments = await github.paginate(github.rest.issues.listComments, {
        ...context.repo,
        issue_number: Number(prNumber),
        per_page: 100,
      });
      const existing = comments
        .filter(
          (c) =>
            isTrustedBotComment(c) &&
            typeof c?.body === "string" &&
            c.body.includes(TIDY_STICKY_MARKER),
        )
        .at(-1);
      if (existing?.id) {
        await github.rest.issues.updateComment({
          ...context.repo,
          comment_id: existing.id,
          body: sticky,
        });
      } else {
        await github.rest.issues.createComment({
          ...context.repo,
          issue_number: Number(prNumber),
          body: sticky,
        });
      }
    }
  }
  let watermarksPath = "";
  const selectedTargets = parseSelectedTargets(env.SELECTED_TARGETS);
  const tidyMode = String(env.TIDY_MODE || "periodic-area").trim();
  const outcome = String(env.TIDY_OUTCOME || "")
    .trim()
    .toLowerCase();
  const shouldPublish = env.TIDY_SHOULD_PUBLISH === "true";
  const skipDryRunUnpushed =
    !canPublishWithToken &&
    outcome === "changes-proposed" &&
    shouldPublish &&
    !pushed;
  if (
    env.WATERMARKS_FILE &&
    selectedTargets.length > 0 &&
    tidyMode !== "diff-range" &&
    outcome !== "" &&
    !skipDryRunUnpushed
  ) {
    const priorWatermarks = await readLatestTidyWatermarks({
      github,
      context,
      core,
      baseBranch,
      now,
    });
    const nowIso = new Date(now()).toISOString();
    const nextWatermarks = mergeTidyWatermarks({
      priorWatermarks,
      selectedTargets,
      outcome,
      pushed,
      shouldPublish,
      nowIso,
    });
    writeJson(env.WATERMARKS_FILE, {
      baseBranch,
      recordedAt: nowIso,
      watermarks: nextWatermarks,
    });
    watermarksPath = env.WATERMARKS_FILE;
  }
  core.setOutput("watermarks-path", watermarksPath);
  core.setOutput("pr-number", prNumber);
}
