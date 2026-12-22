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
  combineDiffNumstat,
  evaluateSecurityCarryForward,
  isPriorReviewRunCandidate,
  POLICY_DIGEST_MISMATCH,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  planIncrementalCodeReview,
  validatePriorReviewState,
  verifyPriorReviewRun,
} from "#automation-core";
import { DEFAULT_STAGE_INCREMENTAL_CONFIG } from "#automation-core/config";

const MAX_REVIEW_STATE_BYTES = 1024 * 1024;
const MAX_CANDIDATE_RUNS = 5;
const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const SHA_RE = /^[0-9a-f]{40}$/u;

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CODE_PROMPT_PATH = path.join(
  REPO_ROOT,
  "packages/automation-core/src/capabilities/pull-request-review/code-review.md",
);
const SEC_PROMPT_PATH = path.join(
  REPO_ROOT,
  "packages/automation-core/src/capabilities/pull-request-review/security-review.md",
);
const CODE_SCHEMA_PATH = path.join(
  REPO_ROOT,
  "packages/automation-core/src/capabilities/pull-request-review/code-review.schema.json",
);
const SEC_SCHEMA_PATH = path.join(
  REPO_ROOT,
  "packages/automation-core/src/capabilities/pull-request-review/security-review.schema.json",
);

function readFileOrEmpty(filePath) {
  return filePath && fs.existsSync(filePath)
    ? fs.readFileSync(filePath, "utf8")
    : "";
}

function resolveContainedFile(rootDir, relativePath) {
  if (!rootDir || !relativePath || path.isAbsolute(relativePath)) return "";
  try {
    const realRoot = fs.realpathSync(path.resolve(rootDir));
    const candidate = path.resolve(realRoot, relativePath);
    if (!fs.existsSync(candidate)) return "";
    const realCandidate = fs.realpathSync(candidate);
    const rel = path.relative(realRoot, realCandidate);
    if (
      path.isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith(`..${path.sep}`)
    ) {
      return "";
    }
    return realCandidate;
  } catch {
    return "";
  }
}

function readResolvedPromptContent(promptPath, workspaceDir, fallbackPath) {
  const configured = String(promptPath || "").trim();
  if (!configured) {
    return readFileOrEmpty(fallbackPath);
  }
  const resolved =
    resolveContainedFile(workspaceDir, configured) ||
    resolveContainedFile(REPO_ROOT, configured);
  if (!resolved) {
    return `MISSING_OR_UNTRUSTED_PROMPT:${configured}`;
  }
  return `${configured}\n${fs.readFileSync(resolved, "utf8")}`;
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

function resolveCiWorkflowsCommitSha(env) {
  const fromEnv = String(
    env.CI_WORKFLOWS_SHA || env.GITHUB_ACTION_REF || "",
  ).trim();
  if (SHA_RE.test(fromEnv)) return fromEnv;
  const rev = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const sha = (rev.stdout || "").trim();
  return SHA_RE.test(sha) ? sha : "unknown";
}

/**
 * Compute deterministic SHA-256 `policy_digest` binding resolved stage config,
 * prompts, JSON schemas, trusted owner threat model, `ci-workflows` SHA, and `merge_base`.
 */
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
    ciWorkflowsSha: params.ciWorkflowsSha ?? "",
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
    const name = buf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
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

function buildGitEnv(env) {
  const gitEnv = { ...process.env };
  if (env.GH_TOKEN && env.GITHUB_SERVER_URL) {
    const basic = Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString(
      "base64",
    );
    process.stdout.write(`::add-mask::${basic}\n`);
    Object.assign(gitEnv, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${env.GITHUB_SERVER_URL}/.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    });
  }
  return gitEnv;
}

function ensureCommitAndCheckAncestor(cwd, gitEnv, ancestorSha, headSha) {
  const git = (...args) =>
    spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  if (git("cat-file", "-e", `${ancestorSha}^{commit}`).status !== 0) {
    git(
      "fetch",
      "--quiet",
      "--no-tags",
      "--filter=blob:none",
      "origin",
      ancestorSha,
    );
  }
  if (git("merge-base", "--is-ancestor", ancestorSha, headSha).status === 0) {
    return true;
  }
  git(
    "fetch",
    "--quiet",
    "--no-tags",
    "--filter=blob:none",
    "--deepen=50",
    "origin",
    headSha,
  );
  return git("merge-base", "--is-ancestor", ancestorSha, headSha).status === 0;
}

function splitCombinedDiffBuffers(combined) {
  let offset = 0;
  while (offset < combined.length && combined[offset] === 0x3a) {
    const metaEnd = combined.indexOf(0, offset);
    if (metaEnd === -1) break;
    const meta = combined.subarray(offset, metaEnd).toString("utf8");
    const status = (meta.trim().split(/\s+/u).pop() || "").trim();
    const path1End = combined.indexOf(0, metaEnd + 1);
    if (path1End === -1) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const path2End = combined.indexOf(0, path1End + 1);
      if (path2End === -1) break;
      offset = path2End + 1;
    } else {
      offset = path1End + 1;
    }
  }
  return {
    rawText: combined.subarray(0, offset).toString("utf8"),
    numstatText: combined.subarray(offset).toString("utf8"),
  };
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
      "--find-renames",
      "--find-copies-harder",
      fromSha,
      toSha,
    ],
    { cwd, env: gitEnv },
  );
  if (run.status !== 0) return null;
  const { rawText, numstatText } = splitCombinedDiffBuffers(run.stdout);
  return combineDiffNumstat(
    parseGitDiffRaw(rawText),
    parseGitDiffNumstat(numstatText),
  );
}

function stageFollowUpPartitionArtifacts(params) {
  const { cwd, gitEnv, plan, tier, contextDir, partitionsDir, headSha } =
    params;
  if (!plan.enabled || !SHA_RE.test(plan.priorHeadSha)) return;
  for (const part of plan.partitions) {
    if (part.cached) continue;
    const targetDir =
      tier === 1 ? contextDir : path.join(partitionsDir, part.id);
    if (!targetDir || !fs.existsSync(targetDir)) continue;
    const diffRun =
      part.files.length > 0
        ? spawnSync(
            "git",
            [
              "--literal-pathspecs",
              "-c",
              "core.quotePath=false",
              "diff",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--no-renames",
              "--unified=3",
              plan.priorHeadSha,
              headSha,
              "--",
              ...part.files,
            ],
            { cwd, env: gitEnv, encoding: "utf8" },
          )
        : { status: 0, stdout: "" };
    const deltaDiff =
      diffRun.status === 0 && diffRun.stdout
        ? diffRun.stdout
        : "# No delta diff lines since prior reviewed commit.\n";
    fs.writeFileSync(path.join(targetDir, "delta.diff"), deltaDiff, "utf8");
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

/**
 * Accept a prior state for reuse, or for its round and findings only when the
 * review policy changed since: a new policy must not reuse an old verdict.
 */
function acceptPriorState(params) {
  const checked = validatePriorReviewState(params);
  if (checked.valid) return { state: checked.state, reusable: true };
  if (checked.reason === POLICY_DIGEST_MISMATCH) {
    const underPriorPolicy = validatePriorReviewState({
      ...params,
      currentPolicyDigest: params.state.policy_digest,
    });
    if (underPriorPolicy.valid) {
      return { state: underPriorPolicy.state, reusable: false };
    }
  }
  return { state: null, reusable: false, reason: checked.reason };
}

async function loadVerifiedPriorState({
  github,
  repo,
  repository,
  prNumber,
  headRef,
  currentRunId,
  baseRef,
  mergeBase,
  policyDigest,
  core,
}) {
  if (typeof github?.rest?.actions?.listWorkflowRunsForRepo !== "function") {
    return null;
  }
  const runsRes = await github.rest.actions.listWorkflowRunsForRepo({
    ...repo,
    status: "completed",
    per_page: 100,
    ...(headRef ? { branch: headRef } : {}),
  });
  const candidates = (runsRes?.data?.workflow_runs || [])
    .filter(
      (run) =>
        run &&
        Number(run.id) !== currentRunId &&
        isPriorReviewRunCandidate(run, repository, prNumber),
    )
    .slice(0, MAX_CANDIDATE_RUNS);

  for (const run of candidates) {
    const [checksRes, artifactsRes] = await Promise.all([
      github.rest.checks.listForRef({
        ...repo,
        ref: run.head_sha,
        per_page: 100,
      }),
      github.rest.actions.listWorkflowRunArtifacts({
        ...repo,
        run_id: run.id,
        per_page: 100,
      }),
    ]);
    const verified = verifyPriorReviewRun({
      repository,
      prNumber,
      run,
      checkRuns: checksRes?.data?.check_runs || [],
      artifacts: artifactsRes?.data?.artifacts || [],
    });
    if (!verified.valid || !verified.artifactId) continue;

    const dl = await github.rest.actions.downloadArtifact({
      ...repo,
      artifact_id: verified.artifactId,
      archive_format: "zip",
    });
    const parsedState = extractReviewStateFromZipBuffer(Buffer.from(dl.data));
    const accepted = acceptPriorState({
      state: parsedState,
      repository,
      prNumber,
      expectedRunId: run.id,
      expectedRunAttempt: run.run_attempt,
      baseRef,
      mergeBase,
      currentPolicyDigest: policyDigest,
    });
    if (accepted.state) return accepted;
    core.info?.(
      `Ignored prior review state from run ${run.id}: ${accepted.reason}`,
    );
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
  return list.filter((entry) =>
    activeIdSet.has(String(entry.partition_id || "")),
  );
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

async function tryLoadPriorState(enabled, params) {
  if (!enabled) return null;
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

function readIncrementalInputs(env, context) {
  const codeIncremental = {
    ...DEFAULT_STAGE_INCREMENTAL_CONFIG,
    ...parseJsonObject(env.CODE_INCREMENTAL_CONFIG, {}),
  };
  const secIncremental = {
    ...DEFAULT_STAGE_INCREMENTAL_CONFIG,
    ...parseJsonObject(env.SEC_INCREMENTAL_CONFIG, {}),
  };
  const codeStageConfig = buildEffectiveStageConfig(
    env.CODE_STAGE_CONFIG,
    codeIncremental,
    env,
  );
  const securityStageConfig = buildEffectiveStageConfig(
    env.SEC_STAGE_CONFIG,
    secIncremental,
    env,
  );
  const workspaceDir = env.GITHUB_WORKSPACE || process.cwd();
  const contextDir = String(env.CONTEXT_DIR || "");
  const mergeBase = String(env.MERGE_BASE || "").trim();
  const policyDigest = computeReviewPolicyDigest({
    codeStageConfig,
    securityStageConfig,
    codePrompt: readResolvedPromptContent(
      codeStageConfig.prompt,
      workspaceDir,
      CODE_PROMPT_PATH,
    ),
    securityPrompt: readResolvedPromptContent(
      securityStageConfig.prompt,
      workspaceDir,
      SEC_PROMPT_PATH,
    ),
    codeSchema: readFileOrEmpty(CODE_SCHEMA_PATH),
    securitySchema: readFileOrEmpty(SEC_SCHEMA_PATH),
    ownerThreatModel: readFileOrEmpty(
      contextDir ? path.join(contextDir, "owner-threat-model.md") : "",
    ),
    ciWorkflowsSha: resolveCiWorkflowsCommitSha(env),
    mergeBase,
  });
  const summary = parseJsonObject(
    readFileOrEmpty(
      contextDir ? path.join(contextDir, "partition-summary.json") : "",
    ),
    { tier: 1, partitions: [] },
  );
  const summaryPartitions = Array.isArray(summary.partitions)
    ? summary.partitions
    : [];
  const partitionContentHashes = Object.fromEntries(
    summaryPartitions
      .filter((p) => p?.partitionId && p?.contentHash)
      .map((p) => [String(p.partitionId), String(p.contentHash)]),
  );
  return {
    repository: `${context.repo.owner}/${context.repo.repo}`,
    prNumber: Number(env.PR_NUMBER || "0"),
    headSha: String(env.HEAD_SHA || "").trim(),
    baseSha: String(env.BASE_SHA || "").trim(),
    baseRef: String(env.BASE_REF || "main").trim(),
    mergeBase,
    contextDir,
    codeIncremental,
    secIncremental,
    policyDigest,
    tier: Number(summary.tier || 1),
    summaryPartitions,
    partitionContentHashes,
  };
}

function emitIncrementalOutputs(
  core,
  env,
  policyDigest,
  codePlan,
  secDecision,
) {
  core.setOutput("policy-digest", policyDigest);
  core.setOutput("review-round", String(codePlan.round));
  core.setOutput(
    "code-partition-matrix",
    JSON.stringify({
      partition: buildFilteredMatrix(env.PARTITION_MATRIX, codePlan),
    }),
  );
  core.setOutput("code-carried-forward", String(codePlan.allPartitionsCached));
  core.setOutput(
    "code-carried-forward-provenance",
    codePlan.carriedForwardProvenance,
  );
  core.setOutput("security-carried-forward", String(secDecision.carryForward));
  core.setOutput("security-carried-forward-provenance", secDecision.provenance);
  core.setOutput(
    "origin-security-reviewed-sha",
    secDecision.carryForward ? secDecision.originSha : "",
  );
}

/** Resolve incremental review state, security carry-forward, and code partition cache plan. */
export async function resolveIncrementalReviewState({
  github,
  context,
  core,
  env = process.env,
}) {
  const inputs = readIncrementalInputs(env, context);
  const prior = await tryLoadPriorState(
    inputs.codeIncremental.enabled || inputs.secIncremental.enabled,
    {
      github,
      repo: context.repo,
      repository: inputs.repository,
      prNumber: inputs.prNumber,
      headRef: String(env.GITHUB_HEAD_REF || "").trim(),
      currentRunId: Number(env.GITHUB_RUN_ID || "0"),
      baseRef: inputs.baseRef,
      mergeBase: inputs.mergeBase,
      policyDigest: inputs.policyDigest,
      core,
    },
  );

  const priorState = prior?.state ?? null;
  const reusableState = prior?.reusable ? priorState : null;

  const cwd = env.GITHUB_WORKSPACE || process.cwd();
  const gitEnv = buildGitEnv(env);
  const { originIsAncestor, deltaFiles } = resolveOriginDelta(
    cwd,
    gitEnv,
    reusableState,
    inputs.headSha,
  );
  const secDecision = evaluateSecurityCarryForward({
    incremental: inputs.secIncremental,
    eventName: String(env.EVENT_NAME || context.eventName || ""),
    dependabotTier: String(env.DEPENDABOT_TIER || "not-dependabot"),
    priorState: reusableState,
    originIsAncestor,
    currentMergeRiskTier: String(env.MERGE_RISK_TIER || "medium"),
    deltaFiles,
    filesTruncated: env.FILES_TRUNCATED === "true",
    commitsTruncated: env.COMMITS_TRUNCATED === "true",
  });
  const codePlan = planIncrementalCodeReview({
    incremental: {
      ...inputs.codeIncremental,
      partitionCache:
        inputs.codeIncremental.partitionCache && reusableState !== null,
    },
    priorState,
    partitions: inputs.summaryPartitions.map((p) => ({
      id: String(p.id || ""),
      partitionId: String(p.partitionId || ""),
      contentHash: String(p.contentHash || ""),
      files: Array.isArray(p.requiredFilesReviewed)
        ? p.requiredFilesReviewed.map(String)
        : [],
    })),
  });

  if (codePlan.enabled) {
    ensureCommitAndCheckAncestor(
      cwd,
      gitEnv,
      codePlan.priorHeadSha,
      inputs.headSha,
    );
    stageFollowUpPartitionArtifacts({
      cwd,
      gitEnv,
      plan: codePlan,
      tier: inputs.tier,
      contextDir: inputs.contextDir,
      partitionsDir: String(env.PARTITIONS_OUT_DIR || ""),
      headSha: inputs.headSha,
    });
  }

  writeStagedIncrementalPlan({
    contextDir: inputs.contextDir,
    codePlan,
    secDecision,
    priorState: reusableState,
    policyDigest: inputs.policyDigest,
    baseSha: inputs.baseSha,
    mergeBase: inputs.mergeBase,
    partitionContentHashes: inputs.partitionContentHashes,
  });

  emitIncrementalOutputs(core, env, inputs.policyDigest, codePlan, secDecision);
}
