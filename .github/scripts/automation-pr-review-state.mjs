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
  PARTITION_MAX_BYTES,
  POLICY_DIGEST_MISMATCH,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  planIncrementalCodeReview,
  REVIEW_CALLER_PATH,
  validatePriorReviewState,
  verifyPriorReviewRun,
} from "#automation-core";
import { DEFAULT_STAGE_INCREMENTAL_CONFIG, stagedPromptPath } from "#automation-core/config";

import { buildGitEnv } from "./git-auth-env.mjs";
import { splitCombinedDiff } from "./pr-git.mjs";
import workflowYaml from "./workflow-yaml.cjs";

const { parseWorkflow } = workflowYaml;

const MAX_REVIEW_STATE_BYTES = 1024 * 1024;
const MAX_CANDIDATE_RUNS = 5;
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

function resolveCiWorkflowsCommitSha(env) {
  const fromEnv = String(env.CI_WORKFLOWS_SHA || env.GITHUB_ACTION_REF || "").trim();
  if (SHA_RE.test(fromEnv)) return fromEnv;
  const rev = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const sha = (rev.stdout || "").trim();
  return SHA_RE.test(sha) ? sha : "unknown";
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

function ensureCommit(git, sha) {
  if (git("cat-file", "-e", `${sha}^{commit}`).status !== 0) {
    git("fetch", "--quiet", "--no-tags", "--filter=blob:none", "origin", sha);
  }
}

const isHandStarted = (run) => run.event === "workflow_dispatch";
const REMOTE_TRUSTED_WORKFLOW_RE =
  /^melodic-software\/ci-workflows\/\.github\/workflows\/[^\s@]+@[^\s]+$/u;
const LOCAL_GITHUB_WORKFLOW_RE = /^(?:\.\/|\$\/)\.github\/workflows\/[^\s@]+$/u;
const LOCAL_CALLER_TRUST_PATHS = [
  ".github",
  "packages",
  "vendor",
  "schemas",
  "package.json",
  "package-lock.json",
  ".node-version",
  ".npmrc",
];
const CALLER_RANK = { remote: 0, "local-github": 1, unsafe: 2 };

function classifyCallerJob(job) {
  if (!job || typeof job !== "object" || Array.isArray(job)) return "unsafe";
  if (job.steps !== undefined || typeof job.uses !== "string") return "unsafe";
  const ref = job.uses.trim();
  if (REMOTE_TRUSTED_WORKFLOW_RE.test(ref)) return "remote";
  if (LOCAL_GITHUB_WORKFLOW_RE.test(ref)) return "local-github";
  return "unsafe";
}

function classifyCallerWorkflow(callerYaml) {
  let doc;
  try {
    doc = parseWorkflow(callerYaml);
  } catch {
    return "unsafe";
  }
  const jobs = doc?.jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs)) return "unsafe";
  const entries = Object.values(jobs);
  if (entries.length === 0) return "unsafe";
  let worst = "remote";
  for (const job of entries) {
    const kind = classifyCallerJob(job);
    if (CALLER_RANK[kind] > CALLER_RANK[worst]) worst = kind;
    if (worst === "unsafe") return "unsafe";
  }
  return worst;
}
const PULL_BASE_HISTORY = `query($owner: String!, $repo: String!, $number: Int!, $head: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefName
      baseRefName
      baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
        nodes { __typename }
      }
    }
    pullRequests(headRefName: $head, first: 100) {
      pageInfo { hasNextPage }
      nodes {
        number
        baseRefName
        isCrossRepository
        baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
          nodes { __typename }
        }
      }
    }
  }
}`;
const PULL_HEAD_AND_BASE = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefName
      baseRefName
      baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
        nodes { __typename }
      }
    }
  }
}`;
const SAME_BRANCH_PULLS = `query($owner: String!, $repo: String!, $head: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequests(headRefName: $head, first: 100) {
      pageInfo { hasNextPage }
      nodes {
        number
        baseRefName
        isCrossRepository
        baseChanges: timelineItems(first: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
          nodes { __typename }
        }
      }
    }
  }
}`;

async function queryBaseHistory(github, repo, prNumber, headRef) {
  if (headRef) {
    const data = await github.graphql(PULL_BASE_HISTORY, {
      owner: repo.owner,
      repo: repo.repo,
      number: prNumber,
      head: headRef,
    });
    return {
      pull: data?.repository?.pullRequest,
      sameBranch: data?.repository?.pullRequests,
    };
  }
  const pullData = await github.graphql(PULL_HEAD_AND_BASE, {
    owner: repo.owner,
    repo: repo.repo,
    number: prNumber,
  });
  const pull = pullData?.repository?.pullRequest;
  if (!pull?.headRefName) return { pull, sameBranch: null };
  const branchData = await github.graphql(SAME_BRANCH_PULLS, {
    owner: repo.owner,
    repo: repo.repo,
    head: pull.headRefName,
  });
  return { pull, sameBranch: branchData?.repository?.pullRequests };
}

function hasOtherBasePr(entry, baseRef) {
  if (entry?.isCrossRepository) return false;
  if (entry?.baseRefName !== baseRef) return true;
  return !Array.isArray(entry?.baseChanges?.nodes) || entry.baseChanges.nodes.length > 0;
}

export async function hasCleanBaseHistory({ github, repo, prNumber, headRef, baseRef, core }) {
  const skip = (reason) => {
    core?.info?.(`Skipped prior review state: ${reason}`);
    return { ok: false, headRef: "" };
  };
  if (!baseRef || !Number.isInteger(prNumber) || prNumber <= 0) {
    return skip("pull request metadata is incomplete");
  }
  if (typeof github?.graphql !== "function") {
    return skip("GraphQL client is unavailable to verify base history");
  }
  const { pull, sameBranch } = await queryBaseHistory(github, repo, prNumber, headRef);
  const resolvedHeadRef = pull?.headRefName || "";
  if (
    !resolvedHeadRef ||
    (headRef && resolvedHeadRef !== headRef) ||
    pull.baseRefName !== baseRef
  ) {
    return skip("pull request head/base did not match live metadata");
  }
  if (!Array.isArray(pull.baseChanges?.nodes) || pull.baseChanges.nodes.length > 0) {
    return skip("pull request changed its base branch");
  }
  if (!Array.isArray(sameBranch?.nodes) || sameBranch.pageInfo?.hasNextPage) {
    return skip("same-branch pull request history could not be read completely");
  }
  const badIndex = sameBranch.nodes.findIndex((entry) => hasOtherBasePr(entry, baseRef));
  if (badIndex !== -1) {
    const other = sameBranch.nodes[badIndex];
    return skip(
      `#${other?.number ?? "unknown"} from branch ${resolvedHeadRef} targeted or changed another base branch`,
    );
  }
  return { ok: true, headRef: resolvedHeadRef };
}

function readReviewCallerAt(git, commit) {
  ensureCommit(git, commit);
  const caller = git("show", `${commit}:${REVIEW_CALLER_PATH}`);
  return caller.status === 0 ? caller.stdout : null;
}

function hasNoRemoteBaseTag(git, baseRef) {
  if (git("show-ref", "--verify", "--quiet", `refs/tags/${baseRef}`).status === 0) {
    return false;
  }
  const remote = git("ls-remote", "--exit-code", "origin", `refs/tags/${baseRef}`);
  return remote.status === 2;
}

function isTrustedDispatchRun({ cwd, gitEnv, git, run, mergeBase, baseSha, baseRef }) {
  if (!baseRef || !SHA_RE.test(String(run.head_sha || ""))) return false;
  if (!hasNoRemoteBaseTag(git, baseRef)) return false;
  ensureCommit(git, baseSha);
  if (!ensureCommitAndCheckAncestor(cwd, gitEnv, run.head_sha, baseSha)) return false;
  const [dispatchTree, mergeBaseTree, baseTipTree] = [run.head_sha, mergeBase, baseSha].map(
    (commit) => git("ls-tree", commit, "--", REVIEW_CALLER_PATH),
  );
  if (dispatchTree.status !== 0 || !dispatchTree.stdout.trim()) return false;
  const matchesBaseCaller =
    (mergeBaseTree.status === 0 && dispatchTree.stdout === mergeBaseTree.stdout) ||
    (baseTipTree.status === 0 && dispatchTree.stdout === baseTipTree.stdout);
  if (!matchesBaseCaller) return false;
  const caller = readReviewCallerAt(git, run.head_sha);
  return caller !== null && classifyCallerWorkflow(caller) !== "unsafe";
}

function classifyBaseCallers(git, mergeBase, baseSha) {
  const commitsToInspect = baseSha === mergeBase ? [mergeBase] : [mergeBase, baseSha];
  let worst = "remote";
  for (const commit of commitsToInspect) {
    const caller = readReviewCallerAt(git, commit);
    if (caller === null) return "unsafe";
    const kind = classifyCallerWorkflow(caller);
    if (CALLER_RANK[kind] > CALLER_RANK[worst]) worst = kind;
    if (worst === "unsafe") return "unsafe";
  }
  return worst;
}

export function hasReviewWorkflowOfBase({ cwd, gitEnv, run, mergeBase, baseSha, baseRef = "" }) {
  if (!mergeBase || !baseSha) return false;
  const git = (...args) => spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  if (isHandStarted(run)) {
    return isTrustedDispatchRun({ cwd, gitEnv, git, run, mergeBase, baseSha, baseRef });
  }
  ensureCommit(git, run.head_sha);
  ensureCommit(git, mergeBase);
  const [own, base] = [run.head_sha, mergeBase].map((commit) =>
    git("ls-tree", commit, "--", REVIEW_CALLER_PATH),
  );
  if (own.status !== 0 || base.status !== 0 || own.stdout !== base.stdout || !base.stdout.trim()) {
    return false;
  }
  const worst = classifyBaseCallers(git, mergeBase, baseSha);
  if (worst === "unsafe") return false;
  if (worst === "remote") return true;
  const [ownTree, baseTree] = [run.head_sha, mergeBase].map((commit) =>
    git("ls-tree", commit, "--", ...LOCAL_CALLER_TRUST_PATHS),
  );
  return ownTree.status === 0 && baseTree.status === 0 && ownTree.stdout === baseTree.stdout;
}

function ensureCommitAndCheckAncestor(cwd, gitEnv, ancestorSha, headSha) {
  const git = (...args) => spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  ensureCommit(git, ancestorSha);
  if (git("merge-base", "--is-ancestor", ancestorSha, headSha).status === 0) {
    return true;
  }
  git("fetch", "--quiet", "--no-tags", "--filter=blob:none", "--deepen=50", "origin", headSha);
  return git("merge-base", "--is-ancestor", ancestorSha, headSha).status === 0;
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

async function tryAcceptCandidateRun(run, params) {
  const {
    github,
    repo,
    repository,
    prNumber,
    baseRef,
    baseSha,
    mergeBase,
    policyDigest,
    cwd,
    gitEnv,
    core,
  } = params;
  if (!hasReviewWorkflowOfBase({ cwd, gitEnv, run, mergeBase, baseSha, baseRef })) {
    core.info?.(
      `Ignored review run ${run.id}: its commit changes the review caller or local trust paths, the base caller is missing or has a job that is not a trusted reusable-workflow call, the dispatch commit is not on ${baseRef}, or the caller could not be read`,
    );
    return null;
  }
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
    baseRef,
    run,
    checkRuns: checksRes?.data?.check_runs || [],
    artifacts: artifactsRes?.data?.artifacts || [],
  });
  if (!verified.valid || !verified.artifactId) return null;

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
    expectedHeadSha: isHandStarted(run) ? "" : run.head_sha,
    baseRef,
    mergeBase,
    currentPolicyDigest: policyDigest,
  });
  if (accepted.state) return accepted;
  core.info?.(`Ignored prior review state from run ${run.id}: ${accepted.reason}`);
  return null;
}

function runMatchesExpectedBranch(run, resolvedHeadRef, baseRef) {
  if (!run?.head_branch) return false;
  return isHandStarted(run) ? run.head_branch === baseRef : run.head_branch === resolvedHeadRef;
}

async function listCandidateRuns({
  github,
  repo,
  repository,
  prNumber,
  headRef,
  baseRef,
  currentRunId,
}) {
  const selectMatching = (res, expectedHandStarted) =>
    (res?.data?.workflow_runs || [])
      .filter(
        (run) =>
          run &&
          Number(run.id) !== currentRunId &&
          isHandStarted(run) === expectedHandStarted &&
          runMatchesExpectedBranch(run, headRef, baseRef) &&
          isPriorReviewRunCandidate(run, repository, prNumber, baseRef),
      )
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, MAX_CANDIDATE_RUNS);

  const [headRes, dispatchRes] = await Promise.all([
    github.rest.actions.listWorkflowRunsForRepo({
      ...repo,
      status: "completed",
      per_page: 100,
      branch: headRef,
    }),
    baseRef && baseRef !== headRef
      ? github.rest.actions.listWorkflowRunsForRepo({
          ...repo,
          status: "completed",
          per_page: 100,
          branch: baseRef,
          event: "workflow_dispatch",
        })
      : Promise.resolve(null),
  ]);
  const byId = new Map();
  for (const run of [
    ...selectMatching(headRes, false),
    ...selectMatching(dispatchRes ?? headRes, true),
  ]) {
    if (!byId.has(Number(run.id))) byId.set(Number(run.id), run);
  }
  return [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id));
}

async function loadVerifiedPriorState(params) {
  const { github, repo, repository, prNumber, headRef, currentRunId, baseRef, core } = params;
  if (typeof github?.rest?.actions?.listWorkflowRunsForRepo !== "function") {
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
    currentRunId,
  });

  for (const run of candidates) {
    const accepted = await tryAcceptCandidateRun(run, params);
    if (accepted) return accepted;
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
  const codeStageConfig = buildEffectiveStageConfig(env.CODE_STAGE_CONFIG, codeIncremental, env);
  const securityStageConfig = buildEffectiveStageConfig(env.SEC_STAGE_CONFIG, secIncremental, env);
  const contextDir = String(env.CONTEXT_DIR || "");
  const readStagedFile = (name) => readFileOrEmpty(contextDir ? path.join(contextDir, name) : "");
  const readStagedPrompt = (stage) =>
    fs.readFileSync(path.join(contextDir, path.basename(stagedPromptPath(stage))), "utf8");
  const mergeBase = String(env.MERGE_BASE || "").trim();
  const policyDigest = computeReviewPolicyDigest({
    codeStageConfig,
    securityStageConfig,
    codePrompt: readStagedPrompt("code-review"),
    securityPrompt: readStagedPrompt("security-review"),
    codeSchema: readFileOrEmpty(CODE_SCHEMA_PATH),
    securitySchema: readFileOrEmpty(SEC_SCHEMA_PATH),
    ownerThreatModel: readStagedFile("owner-threat-model.md"),
    policyContext: readStagedFile("policy-context.md"),
    reviewCriteria: readStagedFile("org-review.md"),
    ciWorkflowsSha: resolveCiWorkflowsCommitSha(env),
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
    headSha: String(env.HEAD_SHA || "").trim(),
    baseSha: String(env.BASE_SHA || "").trim(),
    baseRef: String(env.BASE_REF || "").trim(),
    mergeBase,
    contextDir,
    codeIncremental,
    secIncremental,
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
  const plan = planIncrementalCodeReview({ ...codeReview, priorState });
  if (!plan.enabled) return plan;
  const { headSha, tier, contextDir, unseenFiles } = inputs;
  ensureCommitAndCheckAncestor(cwd, gitEnv, plan.priorHeadSha, headSha);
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
  return planIncrementalCodeReview({ ...codeReview, priorState: null });
}

/** Resolve incremental review state, security carry-forward, and code partition cache plan. */
export async function resolveIncrementalReviewState({ github, context, core, env = process.env }) {
  const inputs = readIncrementalInputs(env, context);
  const cwd = env.GITHUB_WORKSPACE || process.cwd();
  const gitEnv = buildGitEnv(env);
  const eventName = String(env.EVENT_NAME || context.eventName || "");
  const startedByHand = eventName === "workflow_dispatch";
  const prior = await tryLoadPriorState(
    !startedByHand && (inputs.codeIncremental.enabled || inputs.secIncremental.enabled),
    {
      github,
      repo: context.repo,
      repository: inputs.repository,
      prNumber: inputs.prNumber,
      headRef: String(env.GITHUB_HEAD_REF || "").trim(),
      currentRunId: Number(env.GITHUB_RUN_ID || "0"),
      baseRef: inputs.baseRef,
      baseSha: inputs.baseSha,
      mergeBase: inputs.mergeBase,
      policyDigest: inputs.policyDigest,
      cwd,
      gitEnv,
      core,
    },
  );

  const priorState = prior?.state ?? null;
  const reusableState = prior?.reusable ? priorState : null;

  const { originIsAncestor, deltaFiles } = resolveOriginDelta(
    cwd,
    gitEnv,
    reusableState,
    inputs.headSha,
  );
  const secDecision = evaluateSecurityCarryForward({
    incremental: inputs.secIncremental,
    eventName,
    dependabotTier: String(env.DEPENDABOT_TIER || "not-dependabot"),
    priorState: reusableState,
    originIsAncestor,
    currentMergeRiskTier: String(env.MERGE_RISK_TIER || "medium"),
    deltaFiles,
    filesTruncated: env.FILES_TRUNCATED === "true",
    commitsTruncated: env.COMMITS_TRUNCATED === "true",
  });
  const codeReview = {
    incremental: {
      ...inputs.codeIncremental,
      partitionCache: inputs.codeIncremental.partitionCache && reusableState !== null,
    },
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
    priorState: reusableState,
    policyDigest: inputs.policyDigest,
    baseSha: inputs.baseSha,
    mergeBase: inputs.mergeBase,
    partitionContentHashes: inputs.partitionContentHashes,
  });

  emitIncrementalOutputs(core, env, inputs.policyDigest, codePlan, secDecision);
}
