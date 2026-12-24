import { isPlainObject } from "./merge-queue.mjs";

export const PASS_FILE_MEMBER = "review-state.json";
const DOCS_ONLY_SKIP_REASON = "docs-only-low-risk";
const CODEX = "codex-fallback";
const STAGE_REVIEWERS = new Set(["", CODEX]);
const PARTITION_REVIEWERS = new Set(["primary", "fallback", "subscription", "api-key", CODEX]);

export const passFileName = (prNumber, run) =>
  `automation-review-state-${prNumber}-${run.id}-${run.run_attempt ?? 1}`;

function parsePassFile(text) {
  try {
    const state = JSON.parse(text);
    return isPlainObject(state) ? state : null;
  } catch {
    return null;
  }
}

function stageRefusal(name, stage, onlyClean) {
  if (stage?.verdict !== "pass") {
    return `the ${name} verdict is '${String(stage?.verdict ?? "missing")}'`;
  }
  if (onlyClean && stage.findings_count !== 0) return `the ${name} has findings`;
  const mayReview = (reviewers, source) =>
    reviewers.has(source) && !(onlyClean && source === CODEX);
  const partitions = Array.isArray(stage.partitions) ? stage.partitions : [];
  const others = [
    ...[stage.provenance].filter((source) => !mayReview(STAGE_REVIEWERS, source)),
    ...(partitions.length > 0 ? partitions : [null])
      .map((partition) => partition?.provenance)
      .filter((source) => !mayReview(PARTITION_REVIEWERS, source)),
  ];
  return others.length > 0
    ? `the ${name} pass came from '${String(others[0] || "unknown")}' and not from a reviewer of this run`
    : "";
}

export const skippedAsDocsOnly = (stage) =>
  stage?.verdict === "skip" && !stage.provenance && stage.skip_reason === DOCS_ONLY_SKIP_REASON;

/**
 * Why this review state does not prove both reviews of the pull request, or an empty string.
 * `onlyClean` also refuses findings, a skipped review and Codex, whose number of findings can be unknown.
 */
export function reviewStateRefusal(state, { repository, run, prNumber, onlyClean, ...pull }) {
  for (const [field, expected] of [
    ["schema_version", 2],
    ["repository", repository],
    ["pr_number", prNumber],
    ["run_id", run.id],
    ["run_attempt", run.run_attempt ?? 1],
    ["head_sha", pull.headSha],
    ["base_ref", pull.baseRef],
  ]) {
    if (state[field] !== expected) {
      return `the review file names ${field} '${String(state[field] ?? "")}' instead of '${expected}'`;
    }
  }
  return (
    stageRefusal("code review", state.code_review, onlyClean) ||
    (!onlyClean && skippedAsDocsOnly(state.security_review)
      ? ""
      : stageRefusal("security review", state.security_review, onlyClean))
  );
}

export function passFileRefusal(text, expected) {
  const state = parsePassFile(text);
  return state ? reviewStateRefusal(state, expected) : "the review file could not be read";
}
