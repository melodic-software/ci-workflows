/**
 * Thin GitHub Actions I/O adapter for `.github/workflows/recover-red-main.yml`.
 * Delegates all attribution, recovery decision, revert planning, and clearance
 * rules to the pure `@melodic-software/automation-core` `red-main-recovery` slice.
 */

import { execFileSync } from "node:child_process";
import process from "node:process";

import {
  attributeRedMainCulprit,
  buildFirstParentRange,
  classifyCommitStatus,
  confirmPersistentFailure,
  decideRedMainRecovery,
  evaluateClearedDemotionIssues,
  extractFailingCheckNames,
  extractRedMainRevertCulprit,
  isFailedRunConclusion,
  POST_MERGE_REVERTED_LABEL,
  planSignedRevert,
  resolveRedMainRecoveryConfig,
} from "#automation-core";
import { loadWorkspaceConfig } from "../actions/run-automation-core/commands/shared.ts";

const CAPABILITY_ID = "recover-red-main";
const SHA40_RE = /^[0-9a-f]{40}$/u;
const DEMOTION_MARKER_PREFIX = "<!-- red-main-demotion sha=";
const REVERT_BRANCH_RE = /^red-main-revert\/[0-9a-f]{7,40}$/u;
const ALLOWED_MODES = new Set(["000000", "100644", "100755", "120000"]);
const MAX_BLOB_BYTES = 32 * 1024 * 1024;
const RECOVERY_RUN_EVENTS = Object.freeze(["push", "schedule"]);
const DEFAULT_WORKFLOW_NAME = "PR Require Checks";

function skipWhenCapabilityDisabled(core, env) {
  const { config, source } = loadWorkspaceConfig({
    workspaceDir: env.REPO_DIR || process.cwd(),
    configPath: String(env.AUTOMATION_CONFIG_PATH || "").trim(),
    allowWorkspaceOverride: true,
  });
  const enabled = config.capabilities[CAPABILITY_ID]?.enabled ?? true;
  if (enabled) return false;
  const reason = `capabilities.${CAPABILITY_ID}.enabled is false in ${source} on the default branch`;
  core.notice(`Red-main recovery skipped: ${reason}.`);
  core.setOutput("reason", reason);
  return true;
}

function gitText(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_BLOB_BYTES,
  });
}

function parseRawDiffZ(raw) {
  if (!raw) return [];
  const parts = raw.split("\0");
  const changes = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const filePath = parts[i + 1];
    if (!meta || !filePath) continue;
    const [srcMode, dstMode, , dstSha] = meta.slice(1).split(" ");
    if (!ALLOWED_MODES.has(srcMode) || !ALLOWED_MODES.has(dstMode)) {
      throw new Error(
        `revert touches unsupported git mode (${srcMode} -> ${dstMode}) at ${filePath}`,
      );
    }
    changes.push({ path: filePath, srcMode, dstMode, dstSha });
  }
  return changes;
}

export function computeCleanRevertTree(repoDir, culpritSha) {
  if (!SHA40_RE.test(String(culpritSha || ""))) {
    throw new Error("culpritSha must be a 40-hex commit SHA");
  }
  const baseSha = gitText(repoDir, ["rev-parse", "HEAD"]).trim();
  const baseTree = gitText(repoDir, ["rev-parse", "HEAD^{tree}"]).trim();
  let mergeOut;
  try {
    mergeOut = gitText(repoDir, [
      "merge-tree",
      "--write-tree",
      `--merge-base=${culpritSha}`,
      "HEAD",
      `${culpritSha}^`,
    ]);
  } catch (error) {
    if (error?.status === 1) {
      return { ok: false, reason: "revert conflicts with base branch tip" };
    }
    throw error;
  }
  const revertTree = mergeOut.split("\n")[0].trim();
  if (!SHA40_RE.test(revertTree)) {
    return {
      ok: false,
      reason: "git merge-tree did not emit a valid tree SHA",
    };
  }
  const raw = gitText(repoDir, [
    "diff-tree",
    "-r",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "-z",
    "HEAD",
    revertTree,
  ]);
  const changes = parseRawDiffZ(raw).map(
    ({ path, srcMode, dstMode, dstSha }) => {
      if (dstMode === "000000") return { path, mode: srcMode, content: null };
      const content = execFileSync(
        "git",
        ["-C", repoDir, "cat-file", "blob", dstSha],
        { maxBuffer: MAX_BLOB_BYTES },
      );
      return { path, mode: dstMode, content };
    },
  );
  return { ok: true, baseSha, baseTree, revertTree, changes };
}

function listFirstParentCommits(repoDir, limit = 50) {
  const raw = gitText(repoDir, [
    "log",
    "--first-parent",
    `-${limit}`,
    "--format=%H%x09%P%x09%s%x09%cI",
  ]);
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, parents, subject, committedAt] = line.split("\t");
      const parentSha = (parents || "").split(" ")[0] || null;
      return {
        sha,
        parentSha,
        subject: subject || "",
        committedAt: committedAt || "",
      };
    });
}

async function listDefaultBranchRuns(github, repo, branch, workflowName) {
  const pages = await Promise.all(
    RECOVERY_RUN_EVENTS.map((event) =>
      github.rest.actions.listWorkflowRunsForRepo({
        ...repo,
        branch,
        event,
        per_page: 100,
      }),
    ),
  );
  return pages
    .flatMap(({ data }) => data?.workflow_runs || [])
    .filter((run) => run.name === workflowName)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

function parseWorkflowName(env) {
  return String(env.WORKFLOW_NAME || "").trim() || DEFAULT_WORKFLOW_NAME;
}

function parseDemotionSha(body) {
  const match = /<!--\s*red-main-demotion\s+sha=([0-9a-f]{40})\s*-->/iu.exec(
    String(body || ""),
  );
  return match?.[1]?.toLowerCase() ?? "";
}

async function listJobsEvidence(github, repo, runId, attemptNumber) {
  const fetchAttempt =
    attemptNumber &&
    attemptNumber >= 1 &&
    typeof github.rest.actions.listJobsForWorkflowRunAttempt === "function";
  const { data } = fetchAttempt
    ? await github.rest.actions.listJobsForWorkflowRunAttempt({
        ...repo,
        run_id: runId,
        attempt_number: attemptNumber,
        per_page: 100,
      })
    : await github.rest.actions.listJobsForWorkflowRun({
        ...repo,
        run_id: runId,
        per_page: 100,
      });
  return (data.jobs || []).map((job) => ({
    id: job.id,
    name: job.name || "",
    conclusion: job.conclusion || "",
    failedSteps: (job.steps || [])
      .filter((s) => s.conclusion === "failure")
      .map((s) => s.name || "")
      .filter(Boolean),
  }));
}

async function fetchRunAttemptEvidence(github, repo, run) {
  if (!run?.id || run.conclusion !== "failure") {
    return { firstAttempt: null, latestAttempt: null, failingChecks: [] };
  }
  const attempt = Math.max(1, Number(run.run_attempt || 1));
  const latestJobs = await listJobsEvidence(
    github,
    repo,
    run.id,
    attempt >= 2 ? attempt : undefined,
  );
  const latestChecks = extractFailingCheckNames(latestJobs);
  if (attempt < 2) {
    return {
      firstAttempt: {
        attempt: 1,
        conclusion: "failure",
        failingChecks: latestChecks,
      },
      latestAttempt: null,
      failingChecks: latestChecks,
    };
  }
  const firstJobs = await listJobsEvidence(github, repo, run.id, 1);
  const firstChecks = extractFailingCheckNames(firstJobs);
  return {
    firstAttempt: {
      attempt: 1,
      conclusion: "failure",
      failingChecks: firstChecks,
    },
    latestAttempt: {
      attempt,
      conclusion: String(run.conclusion || "failure"),
      failingChecks: latestChecks,
    },
    failingChecks: latestChecks,
  };
}

async function ensureDemotionIssue({
  github,
  repo,
  headSha,
  workflowName,
  runUrl,
  failingChecks,
  culpritSha,
  decision,
  reasons,
}) {
  const marker = `${DEMOTION_MARKER_PREFIX}${headSha} -->`;
  const existing = await github.rest.issues.listForRepo({
    ...repo,
    state: "open",
    labels: "red-main",
    per_page: 50,
  });
  const match = (existing.data || []).find((issue) =>
    String(issue.body || "").includes(marker),
  );
  if (match) return match.number;

  const body = [
    marker,
    "",
    `Default branch check \`${workflowName}\` failed on \`${headSha.slice(0, 12)}\`.`,
    "",
    `- Failing run: ${runUrl || "n/a"}`,
    `- Failing checks: ${failingChecks.length > 0 ? failingChecks.join(", ") : "unknown"}`,
    `- Attributed culprit: ${culpritSha ? `\`${culpritSha.slice(0, 12)}\`` : "unattributed"}`,
    `- Recovery decision: \`${decision}\`${reasons.length > 0 ? ` (${reasons.join("; ")})` : ""}`,
  ].join("\n");

  const created = await github.rest.issues.create({
    ...repo,
    title: `chore(red-main): ${workflowName} failed on ${headSha.slice(0, 12)}`,
    body,
    labels: ["red-main"],
  });
  return created.data.number;
}

function buildStatusesBySha({
  range,
  runOf,
  evidenceBySha,
  headChecks,
  requireConfirmedRerun,
}) {
  const statusesBySha = {};
  for (const sha of range ?? []) {
    const ev = evidenceBySha[sha];
    statusesBySha[sha] = classifyCommitStatus({
      conclusion: runOf(sha)?.conclusion ?? null,
      firstAttempt: ev?.firstAttempt ?? null,
      latestAttempt: ev?.latestAttempt ?? null,
      headFailingChecks: headChecks,
      requireConfirmedRerun,
    });
  }
  return statusesBySha;
}

function buildFailureConfirmation({
  targetEvidence,
  headChecks,
  requireConfirmedRerun,
  canPushRevert,
}) {
  if (!requireConfirmedRerun) {
    return {
      confirmed: true,
      reason: "rerun confirmation disabled by configuration",
      overlappingChecks: headChecks,
    };
  }
  if (!targetEvidence?.firstAttempt || !targetEvidence?.latestAttempt) {
    return {
      confirmed: false,
      reason: canPushRevert
        ? "awaiting rerun confirmation before auto-revert"
        : "no re-run of the failed workflow completed",
      overlappingChecks: [],
    };
  }
  return confirmPersistentFailure(
    targetEvidence.firstAttempt,
    targetEvidence.latestAttempt,
  );
}

async function evaluateCulpritPlan({
  github,
  repo,
  repoDir,
  branch,
  commits,
  culpritSha,
  config,
  canPushRevert,
  targetRun,
  headChecks,
}) {
  const culpritCommit = commits.find((c) => c.sha === culpritSha);
  const prMatch = /\(#(\d+)\)$/u.exec(culpritCommit?.subject || "");
  const culpritPrNumber = prMatch ? Number.parseInt(prMatch[1], 10) : 0;
  const revertTree = computeCleanRevertTree(repoDir, culpritSha);
  const openPulls = await github.rest.pulls.list({
    ...repo,
    state: "all",
    per_page: 50,
  });
  const pulls = openPulls.data || [];
  const cutoffMs = Date.now() - 24 * 3_600_000;
  const revertsInLast24h = pulls.filter(
    (pr) =>
      Date.parse(pr.created_at) > cutoffMs &&
      Boolean(extractRedMainRevertCulprit(pr.body || "")),
  ).length;
  const alreadyDecided = pulls.some(
    (pr) => extractRedMainRevertCulprit(pr.body || "") === culpritSha,
  );
  const culprit = {
    sha: culpritSha,
    message: culpritCommit?.subject || culpritSha,
    mergedAt: culpritCommit?.committedAt || new Date().toISOString(),
    ...(culpritPrNumber > 0 ? { prNumber: culpritPrNumber } : {}),
  };
  const decisionResult = decideRedMainRecovery({
    culprit,
    trustedEnqueuers: [],
    config,
    nowIso: new Date().toISOString(),
    revertsInLast24h,
    alreadyDecided,
    revertAppliesCleanly: revertTree.ok,
    canPushRevert,
  });
  const plan =
    decisionResult.decision === "auto-revert"
      ? planSignedRevert({
          culprit,
          failingRunUrl: String(targetRun?.html_url || ""),
          failingChecks: headChecks,
          baseBranch: branch,
        })
      : null;
  return { decisionResult, plan, culpritPrNumber };
}

function parseAssessInputs(env) {
  const options = JSON.parse(String(env.OPTIONS_JSON || "{}") || "{}");
  const config = resolveRedMainRecoveryConfig({
    dryRun:
      typeof options["auto-revert"] === "boolean" && !options["auto-revert"],
    ...(options.config && typeof options.config === "object"
      ? options.config
      : {}),
  });
  return {
    repoDir: env.REPO_DIR || process.cwd(),
    branch: String(env.BASE_BRANCH || "main").trim() || "main",
    workflowName: parseWorkflowName(env),
    runId: Number.parseInt(String(env.RUN_ID || "0"), 10),
    headSha: String(env.HEAD_SHA || "")
      .trim()
      .toLowerCase(),
    config,
    canPushRevert: Boolean(env.BROKER_URL && env.BROKER_AUDIENCE),
  };
}

async function fetchTargetRunContext({
  github,
  repo,
  branch,
  workflowName,
  runId,
  headSha,
}) {
  const matchingRuns = await listDefaultBranchRuns(
    github,
    repo,
    branch,
    workflowName,
  );
  const latestGreen = matchingRuns.find((r) => r.conclusion === "success");
  const targetRun =
    (runId > 0 ? matchingRuns.find((r) => r.id === runId) : null) ||
    matchingRuns.find((r) => r.head_sha?.toLowerCase() === headSha);
  const targetEvidence = await fetchRunAttemptEvidence(github, repo, targetRun);
  return {
    matchingRuns,
    latestGreen,
    targetRun,
    targetEvidence,
    headChecks: targetEvidence.failingChecks,
  };
}

async function collectRangeEvidence({
  github,
  repo,
  range,
  runOf,
  headSha,
  targetEvidence,
}) {
  const evidenceBySha = {};
  for (const sha of range ?? []) {
    if (sha === headSha && targetEvidence) {
      evidenceBySha[sha] = targetEvidence;
      continue;
    }
    evidenceBySha[sha] = await fetchRunAttemptEvidence(
      github,
      repo,
      runOf(sha),
    );
  }
  return evidenceBySha;
}

async function resolveRedMainAttribution({
  github,
  repo,
  repoDir,
  headSha,
  latestGreen,
  matchingRuns,
  targetRun,
  targetEvidence,
  headChecks,
  config,
  canPushRevert,
}) {
  const runOf = (sha) =>
    sha === headSha
      ? targetRun
      : matchingRuns.find((r) => r.head_sha?.toLowerCase() === sha);
  const commits = listFirstParentCommits(repoDir, 50);
  const baseGreenSha = latestGreen?.head_sha?.toLowerCase() || "";
  const range = baseGreenSha
    ? buildFirstParentRange({
        baseGreenSha,
        headRedSha: headSha,
        commits: commits.map((c) => ({ sha: c.sha, parentSha: c.parentSha })),
      })
    : null;
  const evidenceBySha = await collectRangeEvidence({
    github,
    repo,
    range,
    runOf,
    headSha,
    targetEvidence,
  });
  const statusesBySha = buildStatusesBySha({
    range,
    runOf,
    evidenceBySha,
    headChecks,
    requireConfirmedRerun: config.requireConfirmedRerun,
  });
  const attribution = range
    ? attributeRedMainCulprit({ baseGreenSha, range, statusesBySha })
    : {
        culpritSha: null,
        transitions: [],
        untested: [],
        reason: "no recent green baseline commit found on base branch",
      };
  return {
    commits,
    attribution,
    confirmation: buildFailureConfirmation({
      targetEvidence,
      headChecks,
      requireConfirmedRerun: config.requireConfirmedRerun,
      canPushRevert,
    }),
  };
}

function writeAssessmentOutputs({
  core,
  plan,
  config,
  decisionResult,
  culpritSha,
  culpritPrNumber,
  issueNumber,
}) {
  const shouldRevert = Boolean(plan) && !config.dryRun;
  core.setOutput("should-revert", String(shouldRevert));
  core.setOutput("decision", decisionResult.decision);
  core.setOutput("culprit-sha", culpritSha || "");
  core.setOutput(
    "culprit-pr-number",
    culpritPrNumber > 0 ? String(culpritPrNumber) : "",
  );
  core.setOutput("demotion-issue-number", String(issueNumber));
  core.setOutput("revert-branch", plan?.branchName || "");
  core.setOutput("revert-title", plan?.prTitle || "");
  core.setOutput("revert-plan-json", plan ? JSON.stringify(plan) : "");
}

export async function assessRedMainRecovery({
  github,
  context,
  core,
  env = process.env,
}) {
  if (skipWhenCapabilityDisabled(core, env)) {
    core.setOutput("should-revert", "false");
    core.setOutput("decision", "none");
    return;
  }
  const {
    repoDir,
    branch,
    workflowName,
    runId,
    headSha,
    config,
    canPushRevert,
  } = parseAssessInputs(env);
  if (!SHA40_RE.test(headSha)) {
    core.setOutput("should-revert", "false");
    core.setOutput("decision", "none");
    core.setOutput("reason", "head-sha is missing or invalid");
    return;
  }

  const { matchingRuns, latestGreen, targetRun, targetEvidence, headChecks } =
    await fetchTargetRunContext({
      github,
      repo: context.repo,
      branch,
      workflowName,
      runId,
      headSha,
    });
  const isRequestedRun = runId > 0 ? targetRun?.id === runId : true;
  if (
    isRequestedRun &&
    targetRun?.conclusion &&
    !isFailedRunConclusion(targetRun.conclusion)
  ) {
    const reason = `run ${targetRun.id} did not fail (conclusion: ${targetRun.conclusion})`;
    core.notice(`Red-main recovery skipped: ${reason}.`);
    core.setOutput("should-revert", "false");
    core.setOutput("decision", "none");
    core.setOutput("reason", reason);
    return;
  }
  const { commits, attribution, confirmation } =
    await resolveRedMainAttribution({
      github,
      repo: context.repo,
      repoDir,
      headSha,
      latestGreen,
      matchingRuns,
      targetRun,
      targetEvidence,
      headChecks,
      config,
      canPushRevert,
    });

  const evaluated =
    attribution.culpritSha && confirmation.confirmed
      ? await evaluateCulpritPlan({
          github,
          repo: context.repo,
          repoDir,
          branch,
          commits,
          culpritSha: attribution.culpritSha,
          config,
          canPushRevert,
          targetRun,
          headChecks,
        })
      : {
          decisionResult: {
            decision: "fix-forward",
            reasons: [
              !confirmation.confirmed
                ? confirmation.reason
                : attribution.reason,
            ],
          },
          plan: null,
          culpritPrNumber: 0,
        };
  const { decisionResult, plan, culpritPrNumber } = evaluated;

  const issueNumber = await ensureDemotionIssue({
    github,
    repo: context.repo,
    headSha,
    workflowName,
    runUrl: String(targetRun?.html_url || ""),
    failingChecks: headChecks,
    culpritSha: attribution.culpritSha,
    decision: decisionResult.decision,
    reasons: decisionResult.reasons,
  });

  writeAssessmentOutputs({
    core,
    plan,
    config,
    decisionResult,
    culpritSha: attribution.culpritSha,
    culpritPrNumber,
    issueNumber,
  });
}

async function findExistingRevertBranchSha(github, repo, branch) {
  try {
    const existing = await github.rest.git.getRef({
      ...repo,
      ref: `heads/${branch}`,
    });
    const existingSha = String(existing.data?.object?.sha || "");
    return SHA40_RE.test(existingSha) ? existingSha : "";
  } catch (error) {
    if (error?.status !== 404) throw error;
    return "";
  }
}

async function createRevertTreeEntries(github, repo, changes) {
  const treeEntries = [];
  for (const change of changes) {
    if (change.content === null) {
      treeEntries.push({
        path: change.path,
        mode: change.mode,
        type: "blob",
        sha: null,
      });
      continue;
    }
    const blob = await github.rest.git.createBlob({
      ...repo,
      content: Buffer.from(change.content).toString("base64"),
      encoding: "base64",
    });
    treeEntries.push({
      path: change.path,
      mode: change.mode,
      type: "blob",
      sha: blob.data.sha,
    });
  }
  return treeEntries;
}

export async function pushRedMainRevertBranch({
  github,
  context,
  core,
  env = process.env,
}) {
  const repoDir = env.REPO_DIR || process.cwd();
  const plan = JSON.parse(String(env.REVERT_PLAN_JSON || "{}"));
  const branch = String(plan.branchName || "");
  const culpritSha = String(plan.culpritSha || "");
  if (!REVERT_BRANCH_RE.test(branch) || !SHA40_RE.test(culpritSha)) {
    throw new Error("Invalid revert branch or culprit SHA");
  }
  const computed = computeCleanRevertTree(repoDir, culpritSha);
  if (!computed.ok || computed.changes.length === 0) {
    core.setOutput("push-status", "conflict");
    core.setOutput("head-sha", "");
    return;
  }

  const existingSha = await findExistingRevertBranchSha(
    github,
    context.repo,
    branch,
  );
  if (existingSha) {
    core.setOutput("push-status", "reused");
    core.setOutput("head-sha", existingSha);
    return;
  }

  const treeEntries = await createRevertTreeEntries(
    github,
    context.repo,
    computed.changes,
  );
  const createdTree = await github.rest.git.createTree({
    ...context.repo,
    base_tree: computed.baseTree,
    tree: treeEntries,
  });
  const createdCommit = await github.rest.git.createCommit({
    ...context.repo,
    message: plan.commitMessage,
    tree: createdTree.data.sha,
    parents: [computed.baseSha],
  });
  await github.rest.git.createRef({
    ...context.repo,
    ref: `refs/heads/${branch}`,
    sha: createdCommit.data.sha,
  });
  core.setOutput("push-status", "pushed");
  core.setOutput("head-sha", createdCommit.data.sha);
}

export async function publishRedMainRevertPr({
  github,
  context,
  core,
  env = process.env,
}) {
  const plan = JSON.parse(String(env.REVERT_PLAN_JSON || "{}"));
  const baseBranch = String(env.BASE_BRANCH || "main").trim() || "main";
  const culpritPrNumber = Number.parseInt(
    String(env.CULPRIT_PR_NUMBER || "0"),
    10,
  );
  const existing = await github.rest.pulls.list({
    ...context.repo,
    head: `${context.repo.owner}:${plan.branchName}`,
    state: "all",
    per_page: 10,
  });
  let prNumber = existing.data?.[0]?.number ?? 0;
  let prUrl = existing.data?.[0]?.html_url ?? "";
  if (prNumber === 0) {
    const created = await github.rest.pulls.create({
      ...context.repo,
      title: plan.prTitle,
      head: plan.branchName,
      base: baseBranch,
      body: plan.prBody,
    });
    prNumber = created.data.number;
    prUrl = created.data.html_url;
  }
  await github.rest.issues.addLabels({
    ...context.repo,
    issue_number: prNumber,
    labels: [...(plan.revertPrLabels || ["auto-revert", "break-glass"])],
  });
  if (culpritPrNumber > 0) {
    await github.rest.issues.addLabels({
      ...context.repo,
      issue_number: culpritPrNumber,
      labels: [plan.culpritPrLabel || POST_MERGE_REVERTED_LABEL],
    });
  }
  core.setOutput("revert-pr-number", String(prNumber));
  core.setOutput("revert-pr-url", prUrl);
}

export async function closeClearedRedMainIssues({
  github,
  context,
  core,
  env = process.env,
}) {
  if (skipWhenCapabilityDisabled(core, env)) {
    core.setOutput("closed-count", "0");
    return;
  }
  const repoDir = env.REPO_DIR || process.cwd();
  const branch = String(env.BASE_BRANCH || "main").trim() || "main";
  const runs = await listDefaultBranchRuns(
    github,
    context.repo,
    branch,
    parseWorkflowName(env),
  );
  const latestGreen = runs.find((r) => r.conclusion === "success");
  if (!latestGreen?.head_sha) {
    core.setOutput("closed-count", "0");
    return;
  }
  const commits = listFirstParentCommits(repoDir, 100).map((c) => c.sha);
  const greenIndex = commits.indexOf(latestGreen.head_sha.toLowerCase());
  const openIssuesRes = await github.rest.issues.listForRepo({
    ...context.repo,
    state: "open",
    labels: "red-main",
    per_page: 50,
  });
  const refs = (openIssuesRes.data || [])
    .map((issue) => ({
      number: issue.number,
      title: issue.title || "",
      failingSha: parseDemotionSha(issue.body),
      createdAt: issue.created_at || "",
    }))
    .filter((ref) => ref.failingSha !== "");

  const cleared = evaluateClearedDemotionIssues({
    openDemotionIssues: refs,
    latestGreenSha: latestGreen.head_sha,
    latestGreenAt: latestGreen.updated_at || latestGreen.created_at || "",
    greenAncestorShas: greenIndex === -1 ? [] : commits.slice(greenIndex),
  });
  for (const num of cleared.clearedIssueNumbers) {
    await github.rest.issues.createComment({
      ...context.repo,
      issue_number: num,
      body: `Cleared by green default-branch commit \`${latestGreen.head_sha.slice(0, 12)}\`.`,
    });
    await github.rest.issues.update({
      ...context.repo,
      issue_number: num,
      state: "closed",
      state_reason: "completed",
    });
  }
  core.setOutput("closed-count", String(cleared.clearedIssueNumbers.length));
}
