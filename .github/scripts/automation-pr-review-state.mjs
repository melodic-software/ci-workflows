/**
 * Zero-trust artifact-backed prior review state loader, policy digest calculator,
 * and follow-up delta/findings stager for `_resolve-pr-context.yml`.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { inflateRawSync } from "node:zlib";

import {
  BASE_BRANCH_REVIEW_EVENTS,
  classifyReviewRunOrigin,
  combineDiffNumstat,
  evaluateSecurityCarryForward,
  filterWorkflowRunCandidates,
  isDependabotCarryForwardDisallowed,
  isPriorReviewRunCandidate,
  PARTITION_MAX_BYTES,
  POLICY_DIGEST_MISMATCH,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  planIncrementalCodeReview,
  RESOLVE_CONTEXT_CHECK_NAME,
  REVIEW_CALLER_FILE,
  validatePriorReviewState,
  verifyPriorReviewRun,
} from "#automation-core";
import { GITHUB_MAX_PAGE_SIZE } from "#automation-core/code-hosting";
import { DEFAULT_STAGE_INCREMENTAL_CONFIG, stagedPromptPath } from "#automation-core/config";

import { GLOSSARY_OUTPUT_NAME } from "../actions/collect-review-standards/collect.mjs";
import { DEFAULT_OUTPUT_NAME as REVIEW_CRITERIA_FILE_NAME } from "../actions/collect-review-standards/compose.mjs";
import { resolveWorkflowsRepository } from "./automation-pr-review-caller.mjs";
import { buildGitEnv } from "./git-auth-env.mjs";
import { splitCombinedDiff } from "./pr-git.mjs";
import {
  ensureCommitAndCheckAncestor,
  hasCleanBaseHistory,
  hasReviewWorkflowOfBase,
} from "./review-base-trust.mjs";
import {
  collectReviewContractPaths,
  computeReviewContractDigest,
} from "./review-contract-digest.mjs";
import { readStagedTruncationFlags } from "./stage-policy-input.mjs";
import { OWNER_THREAT_MODEL_FILE_NAME, POLICY_CONTEXT_FILE_NAME } from "./stage-pr-policy.mjs";
import { runsSecurityReview, stageSelected } from "./stage-security-coverage.mjs";

export {
  collectReviewContractPaths,
  computeReviewContractDigest,
  hasCleanBaseHistory,
  hasReviewWorkflowOfBase,
};

const MAX_REVIEW_STATE_BYTES = 1024 * 1024;
const MAX_CANDIDATE_RUNS = 5;
const CRITERIA_FILES_READ_FROM_HEAD = Object.freeze(["AGENTS.md", "automation.json"]);
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const SHA_RE = /^[0-9a-f]{40}$/u;

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CODE_SCHEMA_PATH = path.join(
  REPO_ROOT,
  "packages/automation-core/src/capabilities/pull-request-review/code-review.schema.json",
);
const SEC_SCHEMA_PATH = path.join(
  REPO_ROOT,
  "packages/automation-core/src/capabilities/pull-request-review/security-review.schema.json",
);

function readFileOrEmpty(filePath) {
  return filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

function buildEffectiveStageConfig(rawStageConfig, incrementalConfig, env) {
  const base = parseJsonObject(rawStageConfig, {});
  const overrides = {};
  if (env.OVERRIDE_PROVIDER) overrides.provider = String(env.OVERRIDE_PROVIDER);
  if (env.OVERRIDE_HARNESS) overrides.harness = String(env.OVERRIDE_HARNESS);
  if (env.OVERRIDE_MODEL) overrides.model = String(env.OVERRIDE_MODEL);
  if (env.OVERRIDE_EFFORT) overrides.effort = String(env.OVERRIDE_EFFORT);
  return {
    ...base,
    ...overrides,
    incremental: incrementalConfig,
  };
}

export function computeReviewPolicyDigest(params) {
  const hash = createHash("sha256");
  const canonical = JSON.stringify({
    codeStageConfig: params.codeStageConfig ?? {},
    securityStageConfig: params.securityStageConfig ?? {},
    codePrompt: params.codePrompt ?? "",
    securityPrompt: params.securityPrompt ?? "",
    codeSchema: params.codeSchema ?? "",
    securitySchema: params.securitySchema ?? "",
    ownerThreatModel: params.ownerThreatModel ?? "",
    policyContext: params.policyContext ?? "",
    reviewCriteria: params.reviewCriteria ?? "",
    glossary: params.glossary ?? "",
    headCriteria: params.headCriteria ?? "",
    reviewContractDigest: params.reviewContractDigest ?? "",
    mergeBase: params.mergeBase ?? "",
  });
  hash.update(canonical, "utf8");
  return hash.digest("hex");
}

function findZipEndOfCentralDirectory(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) return i;
  }
  return -1;
}

function readZipEntryData(buf, localOffset, compressedSize, method) {
  if (
    localOffset < 0 ||
    localOffset + 30 > buf.length ||
    buf.readUInt32LE(localOffset) !== ZIP_LOC_SIG
  ) {
    throw new Error("Invalid zip local file header");
  }
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataEnd > buf.length) throw new Error("Truncated zip entry");
  const slice = buf.subarray(dataStart, dataEnd);
  if (method === 0) return slice;
  if (method === 8) {
    return inflateRawSync(slice, { maxOutputLength: MAX_REVIEW_STATE_BYTES });
  }
  throw new Error(`Unsupported zip compression method: ${method}`);
}

/** Safely extract `review-state.json` from a GitHub Actions artifact zip buffer. */
export function extractReviewStateFromZipBuffer(rawBuffer) {
  const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
  const eocdOffset = findZipEndOfCentralDirectory(buf);
  if (eocdOffset < 0) throw new Error("Missing zip EOCD header");
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== ZIP_CEN_SIG) {
      throw new Error("Invalid zip central directory entry");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name !== "review-state.json") continue;
    if (uncompressedSize > MAX_REVIEW_STATE_BYTES) {
      throw new Error("review-state.json exceeds maximum allowed size");
    }
    const content = readZipEntryData(buf, localOffset, compressedSize, method);
    if (content.length > MAX_REVIEW_STATE_BYTES) {
      throw new Error("review-state.json decompressed payload exceeds cap");
    }
    return JSON.parse(content.toString("utf8"));
  }
  throw new Error("review-state.json not found in artifact archive");
}

function parseJsonObject(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function computeDeltaFilesBetweenCommits(cwd, gitEnv, fromSha, toSha) {
  const run = spawnSync(
    "git",
    [
      "--literal-pathspecs",
      "-c",
      "core.quotePath=false",
      "diff",
      "--raw",
      "--numstat",
      "--no-abbrev",
      "-z",
      "--ignore-submodules=none",
      "--find-renames",
      "--find-copies-harder",
      fromSha,
      toSha,
    ],
    { cwd, env: gitEnv },
  );
  if (run.status !== 0) return null;
  const { raw, numstat } = splitCombinedDiff(run.stdout);
  return combineDiffNumstat(
    parseGitDiffRaw(raw.toString("utf8")),
    parseGitDiffNumstat(numstat.toString("utf8")),
  );
}

function showsEarlierUnseenFile({ current, priorState, unseenFiles }) {
  if (!Array.isArray(priorState.unseen_files)) return true;
  const stillUnseen = new Set(unseenFiles.map((file) => file.filename));
  return priorState.unseen_files.some(
    (file) => current.has(file?.filename) && !stillUnseen.has(file.filename),
  );
}

function readPartitionDeltas({ cwd, gitEnv, plan, priorState, headSha, unseenFiles }) {
  const diff = (...args) => {
    const run = spawnSync(
      "git",
      [
        "--literal-pathspecs",
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--text",
        "--ignore-submodules=none",
        "--no-renames",
        ...args,
      ],
      { cwd, env: gitEnv, encoding: "utf8", maxBuffer: PARTITION_MAX_BYTES },
    );
    return run.error || run.status !== 0 ? null : run.stdout;
  };
  const pathsBetween = (from, to) =>
    diff("--name-only", "-z", from, to)?.split("\0").filter(Boolean);
  const paths = pathsBetween(plan.priorHeadSha, headSha);
  const earlierPaths = pathsBetween(priorState.merge_base, plan.priorHeadSha);
  if (!paths || !earlierPaths) return null;
  const filesOf = ({ partitions }) => partitions.flatMap(({ files }) => files);
  const changed = new Set(paths);
  const current = new Set(filesOf(plan));
  const known = changed
    .difference(new Set(earlierPaths))
    .union(new Set(filesOf(priorState.code_review)));
  if (!changed.isSubsetOf(current) || !current.isSubsetOf(known)) return null;
  if (showsEarlierUnseenFile({ current, priorState, unseenFiles })) return null;
  const deltas = new Map();
  for (const part of plan.partitions.filter(({ cached }) => !cached)) {
    const delta = diff("--unified=3", plan.priorHeadSha, headSha, "--", ...part.files);
    if (delta === null) return null;
    deltas.set(part.id, delta);
  }
  return deltas;
}

function stageFollowUpPartitionArtifacts(params) {
  const { plan, deltas, tier, contextDir, partitionsDir } = params;
  for (const part of plan.partitions) {
    if (part.cached) continue;
    const targetDir = tier === 1 ? contextDir : path.join(partitionsDir, part.id);
    if (!targetDir || !fs.existsSync(targetDir)) continue;
    fs.writeFileSync(
      path.join(targetDir, "delta.diff"),
      deltas.get(part.id) || "# No delta diff lines since prior reviewed commit.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(targetDir, "prior-findings.json"),
      JSON.stringify(
        {
          round: plan.round,
          follow_up_mode: plan.effectiveFollowUpMode,
          prior_head_sha: plan.priorHeadSha,
          findings: part.priorFindings,
        },
        null,
        2,
      ),
      "utf8",
    );
  }
}

async function readCandidateRun(run, params) {
  const {
    github,
    repo,
    repository,
    prNumber,
    baseRef,
    baseSha,
    mergeBase,
    policyDigest,
    workflowsRepository,
    cwd,
    gitEnv,
    core,
  } = params;
  if (
    !hasReviewWorkflowOfBase({
      cwd,
      gitEnv,
      run,
      mergeBase,
      baseSha,
      baseRef,
      workflowsRepository,
    })
  ) {
    core.info?.(
      `Ignored review run ${run.id}: its commit changes the review caller or local trust paths, the base caller is missing or has a job that is not a trusted reusable-workflow call, the base-branch run commit is not on ${baseRef}, or the caller could not be read`,
    );
    return null;
  }
  const origin = classifyReviewRunOrigin(run, baseRef);
  const needsResolveCheck = origin === "base-branch-trusted" || run.conclusion !== "success";
  const [checksRes, jobsRes, artifactsRes] = await Promise.all([
    github.rest.checks.listForRef({
      ...repo,
      ref: run.head_sha,
      ...(needsResolveCheck ? { check_name: RESOLVE_CONTEXT_CHECK_NAME, filter: "all" } : {}),
      per_page: GITHUB_MAX_PAGE_SIZE,
    }),
    github.rest.actions.listJobsForWorkflowRunAttempt({
      ...repo,
      run_id: run.id,
      attempt_number: run.run_attempt,
      per_page: GITHUB_MAX_PAGE_SIZE,
    }),
    github.rest.actions.listWorkflowRunArtifacts({
      ...repo,
      run_id: run.id,
      per_page: GITHUB_MAX_PAGE_SIZE,
    }),
  ]);
  const verified = verifyPriorReviewRun({
    repository,
    prNumber,
    baseRef,
    workflowsRepository,
    run,
    checkRuns: checksRes?.data?.check_runs || [],
    attemptJobs: jobsRes?.data?.jobs || [],
    artifacts: artifactsRes?.data?.artifacts || [],
  });
  if (!verified.valid || !verified.artifactId) {
    core.info?.(`Ignored review run ${run.id}: ${verified.reason}`);
    return null;
  }

  const dl = await github.rest.actions.downloadArtifact({
    ...repo,
    artifact_id: verified.artifactId,
    archive_format: "zip",
  });
  const parsedState = extractReviewStateFromZipBuffer(Buffer.from(dl.data));
  const checked = validatePriorReviewState({
    state: parsedState,
    repository,
    prNumber,
    expectedRunId: run.id,
    expectedRunAttempt: run.run_attempt,
    expectedHeadSha: verified.reviewedHeadSha,
    baseRef,
    mergeBase,
    currentPolicyDigest: policyDigest,
  });
  if (checked.valid) return { state: checked.state, policyChanged: false };
  core.info?.(`Ignored prior review state from run ${run.id}: ${checked.reason}`);
  return { state: null, policyChanged: checked.reason === POLICY_DIGEST_MISMATCH };
}

function listPrCommitShas(cwd, gitEnv, mergeBase, headSha) {
  const shas = new Set();
  if (!SHA_RE.test(mergeBase) || !SHA_RE.test(headSha)) return shas;
  if (!ensureCommitAndCheckAncestor(cwd, gitEnv, mergeBase, headSha)) return shas;
  const git = (...args) => spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  const rev = git("rev-list", `${mergeBase}..${headSha}`);
  if (rev.status !== 0) return shas;
  for (const line of String(rev.stdout || "").split(/\r?\n/u)) {
    const sha = line.trim().toLowerCase();
    if (SHA_RE.test(sha)) shas.add(sha);
  }
  shas.add(headSha.toLowerCase());
  return shas;
}

async function listWorkflowScopedRuns({ github, repo, baseRef, event }) {
  if (typeof github?.rest?.actions?.listWorkflowRuns === "function") {
    try {
      return await github.rest.actions.listWorkflowRuns({
        ...repo,
        workflow_id: REVIEW_CALLER_FILE,
        branch: baseRef,
        event,
        status: "completed",
        per_page: GITHUB_MAX_PAGE_SIZE,
      });
    } catch (err) {
      if (Number(err?.status ?? err?.response?.status ?? 0) === 404) {
        return { data: { workflow_runs: [] } };
      }
      throw err;
    }
  }
  if (typeof github?.rest?.actions?.listWorkflowRunsForRepo === "function") {
    return await github.rest.actions.listWorkflowRunsForRepo({
      ...repo,
      status: "completed",
      per_page: GITHUB_MAX_PAGE_SIZE,
      branch: baseRef,
      event,
    });
  }
  return null;
}

async function listCandidateRuns({
  github,
  repo,
  repository,
  prNumber,
  headRef,
  baseRef,
  headSha,
  mergeBase,
  cwd,
  gitEnv,
  currentRunId,
  workflowsRepository,
}) {
  const filterByOrigin = (res, expectedOrigin, expectedEvent = "") =>
    (res?.data?.workflow_runs || []).filter(
      (run) =>
        run &&
        Number(run.id) !== currentRunId &&
        classifyReviewRunOrigin(run, baseRef) === expectedOrigin &&
        (expectedOrigin !== "pr-head" || run.head_branch === headRef) &&
        (expectedEvent === "" || run.event === expectedEvent) &&
        isPriorReviewRunCandidate(run, repository, prNumber, baseRef, { workflowsRepository }),
    );

  const [headRes, dispatchRes, workflowRunRes] = await Promise.all([
    typeof github?.rest?.actions?.listWorkflowRunsForRepo === "function"
      ? github.rest.actions.listWorkflowRunsForRepo({
          ...repo,
          status: "completed",
          per_page: GITHUB_MAX_PAGE_SIZE,
          branch: headRef,
        })
      : Promise.resolve(null),
    baseRef && baseRef !== headRef
      ? listWorkflowScopedRuns({ github, repo, baseRef, event: BASE_BRANCH_REVIEW_EVENTS.DISPATCH })
      : Promise.resolve(null),
    baseRef
      ? listWorkflowScopedRuns({
          github,
          repo,
          baseRef,
          event: BASE_BRANCH_REVIEW_EVENTS.WORKFLOW_RUN,
        })
      : Promise.resolve(null),
  ]);

  const headCandidates = filterByOrigin(headRes, "pr-head")
    .sort((a, b) => Number(b.id) - Number(a.id))
    .slice(0, MAX_CANDIDATE_RUNS);
  const baseBranchRuns = [
    filterByOrigin(
      dispatchRes ?? headRes,
      "base-branch-trusted",
      BASE_BRANCH_REVIEW_EVENTS.DISPATCH,
    ),
    filterByOrigin(workflowRunRes, "base-branch-trusted", BASE_BRANCH_REVIEW_EVENTS.WORKFLOW_RUN),
  ];
  const prCommitShas = baseBranchRuns.some((runs) => runs.length > 0)
    ? listPrCommitShas(cwd, gitEnv, mergeBase, headSha)
    : new Set();
  const baseBranchCandidates = baseBranchRuns.flatMap((runs) =>
    filterWorkflowRunCandidates(runs, prCommitShas, MAX_CANDIDATE_RUNS),
  );

  const byId = new Map();
  for (const run of [...headCandidates, ...baseBranchCandidates]) {
    if (!byId.has(Number(run.id))) byId.set(Number(run.id), run);
  }
  return [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id));
}

async function loadVerifiedPriorState(params) {
  const {
    github,
    repo,
    repository,
    prNumber,
    headRef,
    headSha,
    mergeBase,
    cwd,
    gitEnv,
    currentRunId,
    baseRef,
    workflowsRepository,
    core,
  } = params;
  if (
    typeof github?.rest?.actions?.listWorkflowRunsForRepo !== "function" &&
    typeof github?.rest?.actions?.listWorkflowRuns !== "function"
  ) {
    return null;
  }
  const baseCheck = await hasCleanBaseHistory({
    github,
    repo,
    prNumber,
    headRef,
    baseRef,
    core,
  });
  if (!baseCheck.ok || !baseCheck.headRef) return null;

  const candidates = await listCandidateRuns({
    github,
    repo,
    repository,
    prNumber,
    headRef: baseCheck.headRef,
    baseRef,
    headSha,
    mergeBase,
    cwd,
    gitEnv,
    currentRunId,
    workflowsRepository,
  });

  for (const run of candidates) {
    const candidate = await readCandidateRun(run, params);
    if (candidate?.state) return candidate.state;
    if (candidate?.policyChanged) return null;
  }
  return null;
}

function resolveOriginDelta(cwd, gitEnv, priorState, headSha) {
  if (!priorState) return { originIsAncestor: false, deltaFiles: [] };
  const isAncestor = ensureCommitAndCheckAncestor(
    cwd,
    gitEnv,
    priorState.origin_security_reviewed_sha,
    headSha,
  );
  if (!isAncestor) return { originIsAncestor: false, deltaFiles: [] };
  const computed = computeDeltaFilesBetweenCommits(
    cwd,
    gitEnv,
    priorState.origin_security_reviewed_sha,
    headSha,
  );
  return computed === null
    ? { originIsAncestor: false, deltaFiles: [] }
    : { originIsAncestor: true, deltaFiles: computed };
}

function buildFilteredMatrix(rawMatrix, codePlan) {
  const fullMatrix = parseJsonObject(rawMatrix, { partition: [] });
  const list = Array.isArray(fullMatrix.partition) ? fullMatrix.partition : [];
  if (!codePlan.enabled) return list;
  const activeIdSet = new Set(codePlan.activePartitionIds);
  return list.filter((entry) => activeIdSet.has(String(entry.partition_id || "")));
}

function writeStagedIncrementalPlan(params) {
  if (!params.contextDir || !fs.existsSync(params.contextDir)) return;
  const { codePlan, secDecision, priorState } = params;
  const stagedPlan = {
    round: codePlan.round,
    policyDigest: params.policyDigest,
    baseSha: params.baseSha,
    mergeBase: params.mergeBase,
    originSecurityReviewedSha: secDecision.carryForward
      ? secDecision.originSha
      : priorState?.origin_security_reviewed_sha || "",
    ...(codePlan.allPartitionsCached
      ? {
          codeCarriedForward: {
            originSha: codePlan.priorHeadSha,
            provenance: codePlan.carriedForwardProvenance,
          },
        }
      : {}),
    ...(secDecision.carryForward
      ? {
          securityCarriedForward: {
            originSha: secDecision.originSha,
            provenance: secDecision.provenance,
          },
        }
      : {}),
    cachedCodePartitionIds: codePlan.cachedPartitionIds,
    cachedCodeProvenance: codePlan.enabled ? codePlan.priorHeadSha : "",
    partitionContentHashes: params.partitionContentHashes,
  };
  fs.writeFileSync(
    path.join(params.contextDir, "incremental-plan.json"),
    JSON.stringify(stagedPlan, null, 2),
    "utf8",
  );
}

function isPermissionDeniedError(err) {
  const status = Number(err?.status ?? err?.response?.status ?? 0);
  if (status === 403) return true;
  const msg = String(err?.message || "");
  return /resource not accessible by integration|forbidden|\b403\b/iu.test(msg);
}

async function tryLoadPriorState(params) {
  try {
    return await loadVerifiedPriorState(params);
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      params.core.warning?.(
        `Incremental PR review requires actions: read and checks: read on github.token (HTTP 403: ${err.message}); falling back fail-closed to full review. Ensure the caller workflow and review-pull-request.yml grant actions: read and checks: read before enabling incremental review.`,
      );
      return null;
    }
    params.core.info?.(
      `Could not load prior review state; falling back to full review: ${err.message}`,
    );
    return null;
  }
}

function readHeadCriteria(cwd, gitEnv, headSha) {
  if (!SHA_RE.test(headSha)) return null;
  const tree = spawnSync("git", ["ls-tree", headSha, "--", ...CRITERIA_FILES_READ_FROM_HEAD], {
    cwd,
    env: gitEnv,
    encoding: "utf8",
  });
  return tree.status === 0 ? tree.stdout : null;
}

function readIncrementalInputs({ env, context, cwd, gitEnv }) {
  const codeIncremental = {
    ...DEFAULT_STAGE_INCREMENTAL_CONFIG,
    ...parseJsonObject(env.CODE_INCREMENTAL_CONFIG, {}),
  };
  const secIncremental = {
    ...DEFAULT_STAGE_INCREMENTAL_CONFIG,
    ...parseJsonObject(env.SEC_INCREMENTAL_CONFIG, {}),
  };
  const codeStageConfig = buildEffectiveStageConfig(env.CODE_STAGE_CONFIG, codeIncremental, env);
  const securityStageConfig = buildEffectiveStageConfig(env.SEC_STAGE_CONFIG, secIncremental, env);
  const contextDir = String(env.CONTEXT_DIR || "");
  const readStagedFile = (name) => readFileOrEmpty(contextDir ? path.join(contextDir, name) : "");
  const readStagedPrompt = (stage) =>
    fs.readFileSync(path.join(contextDir, path.basename(stagedPromptPath(stage))), "utf8");
  const mergeBase = String(env.MERGE_BASE || "").trim();
  const headSha = String(env.HEAD_SHA || "").trim();
  const headCriteria = readHeadCriteria(cwd, gitEnv, headSha);
  const policyDigest = computeReviewPolicyDigest({
    codeStageConfig,
    securityStageConfig,
    codePrompt: readStagedPrompt("code-review"),
    securityPrompt: readStagedPrompt("security-review"),
    codeSchema: readFileOrEmpty(CODE_SCHEMA_PATH),
    securitySchema: readFileOrEmpty(SEC_SCHEMA_PATH),
    ownerThreatModel: readStagedFile(OWNER_THREAT_MODEL_FILE_NAME),
    policyContext: readStagedFile(POLICY_CONTEXT_FILE_NAME),
    reviewCriteria: readStagedFile(REVIEW_CRITERIA_FILE_NAME),
    glossary: readStagedFile(GLOSSARY_OUTPUT_NAME),
    headCriteria,
    reviewContractDigest: computeReviewContractDigest(REPO_ROOT),
    mergeBase,
  });
  const summary = parseJsonObject(readStagedFile("partition-summary.json"), {
    tier: 1,
    partitions: [],
  });
  const summaryPartitions = Array.isArray(summary.partitions) ? summary.partitions : [];
  const partitionContentHashes = Object.fromEntries(
    summaryPartitions
      .filter((p) => p?.partitionId && p?.contentHash)
      .map((p) => [String(p.partitionId), String(p.contentHash)]),
  );
  return {
    repository: `${context.repo.owner}/${context.repo.repo}`,
    prNumber: Number(env.PR_NUMBER || "0"),
    headSha,
    headCriteriaRead: headCriteria !== null,
    baseSha: String(env.BASE_SHA || "").trim(),
    baseRef: String(env.BASE_REF || "").trim(),
    mergeBase,
    contextDir,
    truncation: readStagedTruncationFlags(contextDir),
    codeIncremental,
    secIncremental,
    securityStageEnabled: !(
      typeof securityStageConfig.enabled === "boolean" && !securityStageConfig.enabled
    ),
    policyDigest,
    tier: Number(summary.tier || 1),
    summaryPartitions,
    unseenFiles: Array.isArray(summary.unseen_files) ? summary.unseen_files : [],
    partitionContentHashes,
  };
}

function emitIncrementalOutputs(core, env, policyDigest, codePlan, secDecision) {
  core.setOutput("policy-digest", policyDigest);
  core.setOutput("review-round", String(codePlan.round));
  core.setOutput(
    "code-partition-matrix",
    JSON.stringify({
      partition: buildFilteredMatrix(env.PARTITION_MATRIX, codePlan),
    }),
  );
  core.setOutput("code-carried-forward", String(codePlan.allPartitionsCached));
  core.setOutput("code-carried-forward-provenance", codePlan.carriedForwardProvenance);
  core.setOutput("security-carried-forward", String(secDecision.carryForward));
  core.setOutput("security-carried-forward-provenance", secDecision.provenance);
  core.setOutput(
    "origin-security-reviewed-sha",
    secDecision.carryForward ? secDecision.originSha : "",
  );
}

function prepareCodeReview(params) {
  const { codeReview, priorState, inputs, cwd, gitEnv, partitionsDir, core } = params;
  const { headSha, tier, contextDir, unseenFiles } = inputs;
  const plan = planIncrementalCodeReview({
    ...codeReview,
    priorState,
    priorHeadIsAncestor: priorState !== null,
  });
  if (!plan.enabled) return plan;
  const deltas = readPartitionDeltas({
    cwd,
    gitEnv,
    plan,
    priorState,
    headSha,
    unseenFiles,
  });
  if (deltas) {
    stageFollowUpPartitionArtifacts({
      plan,
      deltas,
      tier,
      contextDir,
      partitionsDir,
    });
    return plan;
  }
  core.info?.(
    "The deltas cannot show everything since the last code review; falling back to full review",
  );
  return planIncrementalCodeReview({
    ...codeReview,
    priorState: null,
    priorHeadIsAncestor: false,
  });
}

function mayBuildOnPriorReview({ inputs, eventName, dependabotTier, core }) {
  if (inputs.truncation.filesTruncated || inputs.truncation.commitsTruncated) {
    core.info?.("The staged file or commit list is truncated or unreadable; running a full review");
    return false;
  }
  return (
    eventName !== BASE_BRANCH_REVIEW_EVENTS.DISPATCH &&
    inputs.headCriteriaRead &&
    !isDependabotCarryForwardDisallowed(dependabotTier) &&
    (inputs.codeIncremental.enabled || inputs.secIncremental.enabled)
  );
}

async function loadStateOfAncestorReview({ github, context, core, env, inputs, cwd, gitEnv }) {
  const state = await tryLoadPriorState({
    github,
    repo: context.repo,
    repository: inputs.repository,
    prNumber: inputs.prNumber,
    headRef: String(env.GITHUB_HEAD_REF || "").trim(),
    headSha: inputs.headSha,
    currentRunId: Number(env.GITHUB_RUN_ID || "0"),
    baseRef: inputs.baseRef,
    baseSha: inputs.baseSha,
    mergeBase: inputs.mergeBase,
    policyDigest: inputs.policyDigest,
    workflowsRepository: resolveWorkflowsRepository(env),
    cwd,
    gitEnv,
    core,
  });
  if (state === null || ensureCommitAndCheckAncestor(cwd, gitEnv, state.head_sha, inputs.headSha)) {
    return state;
  }
  core.info?.("The earlier reviewed commit is not an ancestor of this head; running a full review");
  return null;
}

/** Resolve incremental review state, security carry-forward, and code partition cache plan. */
export async function resolveIncrementalReviewState({ github, context, core, env = process.env }) {
  const cwd = env.GITHUB_WORKSPACE || process.cwd();
  const gitEnv = buildGitEnv(env);
  const inputs = readIncrementalInputs({ env, context, cwd, gitEnv });
  const eventName = String(env.EVENT_NAME || context.eventName || "");
  const dependabotTier = String(env.DEPENDABOT_TIER || "not-dependabot");
  const { filesTruncated, commitsTruncated } = inputs.truncation;
  const priorState = mayBuildOnPriorReview({ inputs, eventName, dependabotTier, core })
    ? await loadStateOfAncestorReview({ github, context, core, env, inputs, cwd, gitEnv })
    : null;

  const { originIsAncestor, deltaFiles } = resolveOriginDelta(
    cwd,
    gitEnv,
    priorState,
    inputs.headSha,
  );
  const secDecision = evaluateSecurityCarryForward({
    incremental: inputs.secIncremental,
    eventName,
    dependabotTier,
    priorState,
    originIsAncestor,
    currentMergeRiskTier: String(env.MERGE_RISK_TIER || "medium"),
    deltaFiles,
    filesTruncated,
    commitsTruncated,
  });
  const codeReview = {
    incremental: inputs.codeIncremental,
    dependabotTier,
    securityReviewWillRun: runsSecurityReview({
      selected: stageSelected(env, "security-review"),
      enabled: inputs.securityStageEnabled,
      skipped: String(env.SEC_REVIEW_SKIP_REASON || "").trim() !== "",
      claudeDisabled: env.SEC_CLAUDE_DISABLED === "true",
    }),
    partitions: inputs.summaryPartitions.map((p) => ({
      id: String(p.id || ""),
      partitionId: String(p.partitionId || ""),
      contentHash: String(p.contentHash || ""),
      files: Array.isArray(p.requiredFilesReviewed) ? p.requiredFilesReviewed.map(String) : [],
    })),
  };
  const codePlan = prepareCodeReview({
    codeReview,
    priorState,
    inputs,
    cwd,
    gitEnv,
    partitionsDir: String(env.PARTITIONS_OUT_DIR || ""),
    core,
  });

  writeStagedIncrementalPlan({
    contextDir: inputs.contextDir,
    codePlan,
    secDecision,
    priorState,
    policyDigest: inputs.policyDigest,
    baseSha: inputs.baseSha,
    mergeBase: inputs.mergeBase,
    partitionContentHashes: inputs.partitionContentHashes,
  });

  emitIncrementalOutputs(core, env, inputs.policyDigest, codePlan, secDecision);
}
