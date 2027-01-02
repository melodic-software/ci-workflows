import { execFileSync } from "node:child_process";
import process from "node:process";

import {
  attributeRedMainCulprit,
  buildFirstParentRange,
  classifyCommitStatus,
  confirmPersistentFailure,
  decideRedMainRecovery,
  evaluateClearedDemotionIssues,
  extractRedMainRevertCulprit,
  GITHUB_MAX_PAGE_SIZE,
  isFailedRunConclusion,
  isTrustedAutomationBotComment,
  POST_MERGE_REVERTED_LABEL,
  planSignedRevert,
  renderIssueBody,
  resolveRedMainRecoveryConfig,
} from "#automation-core";
import { readTextNames } from "#automation-core/text-rules";

import { loadWorkspaceConfig } from "../actions/run-automation-core/commands/shared.ts";
import {
  attemptEvidence,
  EVIDENCE,
  findTrigger,
  gateRuns,
  newestDecisiveGateRun,
  newestGateRun,
  recoveryScope,
} from "./automation-red-main-evidence.mjs";

const CAPABILITY_ID = "recover-red-main";
const SHA40_RE = /^[0-9a-f]{40}$/u;
const DEMOTION_MARKER_PREFIX = "<!-- red-main-demotion sha=";
const DEMOTION_ISSUE_AUTHOR = "github-actions[bot]";
const REVERT_BRANCH_RE = /^red-main-revert\/[0-9a-f]{7,40}$/u;
const ALLOWED_MODES = new Set(["000000", "100644", "100755", "120000"]);
const ROLLBACK_WINDOW_MS = 24 * 3_600_000;
const MAX_BLOB_BYTES = 32 * 1024 * 1024;
const ATTRIBUTION_DEPTH = 50;
const CLOSURE_DEPTH = 100;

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
  const [baseSha, baseTree] = gitText(repoDir, ["rev-parse", "HEAD", "HEAD^{tree}"]).split("\n");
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
    return { ok: false, reason: "git merge-tree did not emit a valid tree SHA" };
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
  const changes = parseRawDiffZ(raw).map(({ path, srcMode, dstMode, dstSha }) => {
    if (dstMode === "000000") return { path, mode: srcMode, content: null };
    const content = execFileSync("git", ["-C", repoDir, "cat-file", "blob", dstSha], {
      maxBuffer: MAX_BLOB_BYTES,
    });
    return { path, mode: dstMode, content };
  });
  return { ok: true, baseSha, baseTree, revertTree, changes };
}

function listFirstParentCommits(repoDir, limit) {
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
      return { sha, parentSha, subject: subject || "", committedAt: committedAt || "" };
    });
}

function parseDemotionSha(body) {
  const match = /^<!--\s*red-main-demotion\s+sha=([0-9a-f]{40})\s*-->/iu.exec(String(body || ""));
  return match?.[1]?.toLowerCase() ?? "";
}

async function listOpenDemotionIssues(github, repo) {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: "open",
    creator: DEMOTION_ISSUE_AUTHOR,
    per_page: GITHUB_MAX_PAGE_SIZE,
  });
  return issues.filter((issue) => !issue.pull_request && parseDemotionSha(issue.body) !== "");
}

async function ensureDemotionIssue({
  github,
  repo,
  headSha,
  workflowName,
  runUrl,
  evidence,
  failed,
  failingChecks,
  culpritSha,
  decision,
  reasons,
  textRules,
}) {
  const existing = await listOpenDemotionIssues(github, repo);
  const match = existing.find((issue) => parseDemotionSha(issue.body) === headSha.toLowerCase());
  if (match) return match.number;

  const outcome = failed ? "failed" : "has unknown status";
  const text = [
    `Default branch check \`${workflowName}\` ${outcome} on \`${headSha.slice(0, 12)}\`.`,
    "",
    `- Evidence: ${evidence}`,
    `- Triggering run: ${runUrl || "n/a"}`,
    `- Failing checks: ${failingChecks.length > 0 ? failingChecks.join(", ") : "unknown"}`,
    `- Attributed culprit: ${culpritSha ? `\`${culpritSha.slice(0, 12)}\`` : "unattributed"}`,
    `- Recovery decision: \`${decision}\`${reasons.length > 0 ? ` (${reasons.join("; ")})` : ""}`,
  ].join("\n");
  const body = renderIssueBody(
    {
      summary: `The default branch passes \`${workflowName}\` again.`,
      motivation: "Until it does, changes merge onto a broken state or cannot merge at all.",
      text,
    },
    textRules.issue,
  );

  const created = await github.rest.issues.create({
    ...repo,
    title: `Fix the default branch: ${workflowName} ${outcome} on ${headSha.slice(0, 12)}`,
    body: `${DEMOTION_MARKER_PREFIX}${headSha} -->\n\n${body}`,
  });
  return created.data.number;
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
  return confirmPersistentFailure(targetEvidence.firstAttempt, targetEvidence.latestAttempt);
}

function listPullsCreatedSince(github, repo, sinceMs) {
  return github.paginate(
    github.rest.pulls.list,
    { ...repo, state: "all", sort: "created", direction: "desc", per_page: GITHUB_MAX_PAGE_SIZE },
    ({ data }, done) => {
      if (Date.parse(data.at(-1)?.created_at) < sinceMs) done();
      return data;
    },
  );
}

const isOwnRevert = (pr, { owner, repo }) =>
  isTrustedAutomationBotComment(pr) &&
  pr.head?.repo?.full_name === `${owner}/${repo}` &&
  REVERT_BRANCH_RE.test(pr.head.ref);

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
  textRules,
}) {
  const culpritCommit = commits.find((c) => c.sha === culpritSha);
  const prMatch = /\(#(\d+)\)$/u.exec(culpritCommit?.subject || "");
  const culpritPrNumber = prMatch ? Number.parseInt(prMatch[1], 10) : 0;
  const revertTree = computeCleanRevertTree(repoDir, culpritSha);
  const cutoffMs = Date.now() - ROLLBACK_WINDOW_MS;
  const pulls = await listPullsCreatedSince(
    github,
    repo,
    Math.min(cutoffMs, Date.parse(culpritCommit?.committedAt) || cutoffMs),
  );
  const ownReverts = pulls.filter((pr) => isOwnRevert(pr, repo));
  const revertsInLast24h = ownReverts.filter(
    (pr) =>
      Date.parse(pr.created_at) > cutoffMs && Boolean(extractRedMainRevertCulprit(pr.body || "")),
  ).length;
  const alreadyDecided = ownReverts.some(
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
          textRules,
        })
      : null;
  return { decisionResult, plan, culpritPrNumber };
}

function requestedHeadSha(env) {
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch" && !env.HEAD_SHA) {
    return env.RUN_ID ? undefined : env.GITHUB_SHA || "";
  }
  return String(env.HEAD_SHA || "")
    .trim()
    .toLowerCase();
}

function parseAssessInputs(env) {
  const options = JSON.parse(String(env.OPTIONS_JSON || "{}") || "{}");
  const config = resolveRedMainRecoveryConfig({
    dryRun: String(options["auto-revert"]) === "false",
    ...(options.config && typeof options.config === "object" ? options.config : {}),
  });
  return {
    repoDir: env.REPO_DIR || process.cwd(),
    ...recoveryScope(env),
    automatic: env.GITHUB_EVENT_NAME === "workflow_run",
    runId: Number(env.RUN_ID || 0),
    attempt: Number(env.RUN_ATTEMPT || 0),
    headSha: requestedHeadSha(env),
    config,
    canPushRevert: Boolean(env.BROKER_URL && env.BROKER_AUDIENCE),
  };
}

function unknownAttribution(reason) {
  return { attribution: { culpritSha: null, reason: `unknown: ${reason}` }, commits: [] };
}

async function resolveRedMainAttribution(scope, inputs, targetRun, targetEvidence) {
  if (!targetEvidence)
    return unknownAttribution("run or attempt evidence unavailable or incomplete");
  const { repoDir, headSha, config } = inputs;
  const latestGreen = await newestGateRun(scope, "success");
  if (latestGreen?.conclusion !== "success")
    return unknownAttribution("no verified green baseline");
  const commits = listFirstParentCommits(repoDir, ATTRIBUTION_DEPTH);
  const baseGreenSha = latestGreen.head_sha;
  const range = buildFirstParentRange({
    baseGreenSha,
    headRedSha: headSha,
    commits,
    limit: ATTRIBUTION_DEPTH,
  });
  if (!range?.length)
    return unknownAttribution("no distinct green ancestor in the first-parent window");
  const history = await gateRuns(scope, { created: `>=${latestGreen.created_at}` });
  if (!history) return unknownAttribution("workflow history unavailable or truncated");
  const latest = history.find((run) => run.id === targetRun.id);
  if (
    !latest ||
    latest.run_attempt !== targetRun.run_attempt ||
    latest.conclusion !== targetRun.conclusion
  ) {
    return unknownAttribution("triggering attempt absent or superseded in history");
  }
  const statusesBySha = {};
  for (const sha of range) {
    const run =
      sha === headSha ? targetRun : history.find((candidate) => candidate.head_sha === sha);
    const evidence = sha === headSha ? targetEvidence : await attemptEvidence(scope, run);
    statusesBySha[sha] = classifyCommitStatus({
      conclusion: run?.conclusion ?? null,
      firstAttempt: evidence?.firstAttempt,
      latestAttempt: evidence?.latestAttempt,
      headFailingChecks: targetEvidence.failingChecks,
      requireConfirmedRerun: config.requireConfirmedRerun,
    });
  }
  const attribution = attributeRedMainCulprit({ baseGreenSha, range, statusesBySha });
  if (attribution.untested.length || Object.values(statusesBySha).includes("red-unconfirmed")) {
    return unknownAttribution(
      `incomplete or unconfirmed range (${range.map((sha) => sha.slice(0, 12)).join(", ")})`,
    );
  }
  return { commits, attribution };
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
  core.setOutput("culprit-pr-number", culpritPrNumber > 0 ? String(culpritPrNumber) : "");
  core.setOutput("demotion-issue-number", String(issueNumber));
  core.setOutput("revert-branch", plan?.branchName || "");
  core.setOutput("revert-title", plan?.prTitle || "");
  core.setOutput("revert-plan-json", plan ? JSON.stringify(plan) : "");
}

export async function assessRedMainRecovery({ github, context, core, env = process.env }) {
  if (skipWhenCapabilityDisabled(core, env)) {
    core.setOutput("should-revert", "false");
    core.setOutput("decision", "none");
    return;
  }
  const inputs = parseAssessInputs(env);
  const { repoDir, branch, workflowName, config, canPushRevert } = inputs;
  const scope = { github, repo: context.repo, branch, workflowName, workflowId: inputs.workflowId };
  const { refused, targetRun } = await findTrigger(scope, inputs);
  if (refused) {
    core.warning(`Red-main recovery refused: ${refused}.`);
    core.setOutput("evidence", EVIDENCE.UNKNOWN);
    core.setOutput("decision", "none");
    core.setOutput("should-revert", "false");
    core.setOutput("reason", refused);
    return;
  }
  if (targetRun?.conclusion && !isFailedRunConclusion(targetRun.conclusion)) {
    core.setOutput("evidence", EVIDENCE.COMPLETE);
    const reason = `run ${targetRun.id} did not fail (conclusion: ${targetRun.conclusion})`;
    core.notice(`Red-main recovery skipped: ${reason}.`);
    core.setOutput("should-revert", "false");
    core.setOutput("decision", "none");
    core.setOutput("reason", reason);
    return;
  }
  const textRules = readTextNames(env.STANDARDS_DIR);
  const headSha = targetRun?.head_sha ?? inputs.headSha;
  const gate = { ...scope, workflowId: targetRun?.workflow_id };
  const targetEvidence = await attemptEvidence(gate, targetRun);
  const headChecks = targetEvidence?.failingChecks ?? [];
  const confirmation = buildFailureConfirmation({
    targetEvidence,
    headChecks,
    requireConfirmedRerun: config.requireConfirmedRerun,
    canPushRevert,
  });
  const { commits, attribution } = await resolveRedMainAttribution(
    gate,
    { repoDir, headSha, config },
    targetRun,
    targetEvidence,
  );
  const evidence =
    attribution.culpritSha && confirmation.confirmed ? EVIDENCE.COMPLETE : EVIDENCE.UNKNOWN;
  core.setOutput("evidence", evidence);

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
          textRules,
        })
      : {
          decisionResult: {
            decision: "fix-forward",
            reasons: [
              !targetEvidence || confirmation.confirmed ? attribution.reason : confirmation.reason,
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
    failed: isFailedRunConclusion(targetRun?.conclusion),
    evidence,
    failingChecks: headChecks,
    culpritSha: attribution.culpritSha,
    decision: decisionResult.decision,
    reasons: decisionResult.reasons,
    textRules,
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
    const existing = await github.rest.git.getRef({ ...repo, ref: `heads/${branch}` });
    const existingSha = String(existing.data?.object?.sha || "");
    return SHA40_RE.test(existingSha) ? existingSha : "";
  } catch (error) {
    if (error?.status !== 404) throw error;
    return "";
  }
}

async function createRevertTreeEntries(github, repo, changes) {
  const treeEntries = [];
  for (const { path, mode, content } of changes) {
    let sha = null;
    if (content !== null) {
      const blob = await github.rest.git.createBlob({
        ...repo,
        content: Buffer.from(content).toString("base64"),
        encoding: "base64",
      });
      sha = blob.data.sha;
    }
    treeEntries.push({ path, mode, type: "blob", sha });
  }
  return treeEntries;
}

export async function pushRedMainRevertBranch({ github, context, core, env = process.env }) {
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

  const existingSha = await findExistingRevertBranchSha(github, context.repo, branch);
  if (existingSha) {
    core.setOutput("push-status", "reused");
    core.setOutput("head-sha", existingSha);
    return;
  }

  const treeEntries = await createRevertTreeEntries(github, context.repo, computed.changes);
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

export async function publishRedMainRevertPr({ github, context, core, env = process.env }) {
  const plan = JSON.parse(String(env.REVERT_PLAN_JSON || "{}"));
  const baseBranch = String(env.BASE_BRANCH || "main").trim() || "main";
  const culpritPrNumber = Number.parseInt(String(env.CULPRIT_PR_NUMBER || "0"), 10);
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
    labels: [...plan.revertPrLabels],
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

export async function closeClearedRedMainIssues({ github, context, core, env = process.env }) {
  if (skipWhenCapabilityDisabled(core, env)) return;
  const repoDir = env.REPO_DIR || process.cwd();
  const latestDecisive = await newestDecisiveGateRun({
    github,
    repo: context.repo,
    ...recoveryScope(env),
  });
  core.setOutput("evidence", latestDecisive ? EVIDENCE.COMPLETE : EVIDENCE.UNKNOWN);
  if (latestDecisive?.conclusion !== "success") return;
  const latestGreen = latestDecisive;
  const commits = listFirstParentCommits(repoDir, CLOSURE_DEPTH).map((c) => c.sha);
  const greenIndex = commits.indexOf(latestGreen.head_sha.toLowerCase());
  const openIssues = await listOpenDemotionIssues(github, context.repo);
  const refs = openIssues.map((issue) => ({
    number: issue.number,
    title: issue.title || "",
    failingSha: parseDemotionSha(issue.body),
    createdAt: issue.created_at || "",
  }));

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
}
