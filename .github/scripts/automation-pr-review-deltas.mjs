import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  combineDiffNumstat,
  PARTITION_MAX_BYTES,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  planIncrementalCodeReview,
} from "#automation-core";

import { splitCombinedDiff } from "./pr-git.mjs";
import { ensureCommitAndCheckAncestor } from "./review-base-trust.mjs";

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

export function resolveOriginDelta(cwd, gitEnv, priorState, headSha) {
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

export function prepareCodeReview(params) {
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
