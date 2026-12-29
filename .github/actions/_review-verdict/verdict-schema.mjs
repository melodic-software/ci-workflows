// @ts-check
import { REVIEW_CALLER_PATH, REVIEW_VERDICT_JOB_NAME } from "#automation-core/code-hosting";

import {
  DEFAULT_REFERENCED_VERIFY_WORKFLOWS,
  parseDispatchTriggerOptions,
} from "./dispatch-trigger.mjs";
import { extractQueueScope, isPlainObject, isPositiveInt } from "./merge-queue.mjs";
import {
  asksOwner,
  CARRIED_FORWARD_RE,
  REVIEW_ID,
  SHARED_REVIEW,
  skippedAsDocsOnly,
  validReleasedVerdict,
} from "./pass-file.mjs";

export { parseTelemetryVerdict } from "./verdict-telemetry.mjs";

/** @import { GraphAnswer, Comment, Dimension, RawOptions } from "./types.ts" */
/** @import { ExemptBot, BotEnvelope, BotReview, MatchesCommitRule } from "./types.ts" */
/** @import { Metadata, Timestamp, ParsedComment, CommentQuery, CommentVerdict } from "./types.ts" */
/** @import { ChangedFile } from "../automerge-dependabot/types.ts" */

const VERDICT_MARKER = "<!-- automation-review-pull-request -->";
const VERDICT_V1_RE = /^<!-- automation-review-pull-request:v1 ([^\r\n]+) -->$/u;
const VERDICT_TOKEN_RE = /^[A-Za-z0-9_-]+=[^ \t\r\n<>]+$/u;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;

const DETERMINISTIC_SKIP_PROVENANCES = new Set([
  "automation-off-deterministic",
  "degraded-deterministic",
]);

const ALLOWED_OPTION_KEYS = new Set([
  "allow-carried-forward",
  "base-ref",
  "changed-files",
  "event-listen-slice-seconds",
  "exempt",
  "exempt-bots",
  "exempt-label",
  "fallback-poll-interval-seconds",
  "github-ref",
  "head-repo",
  "poll-attempts",
  "poll-interval-seconds",
  "pr-author",
  "referenced-review-workflow",
  "referenced-verify-workflow",
  "repository",
  "review-event",
  "review-workflow",
  "trusted-actors-file",
  "verdict-bot-id",
  "verdict-bot-login",
  "verdict-check-name",
  "verify-trigger-check-name",
  "wait-budget-seconds",
]);

/** @param {unknown} branch */
function normalizeBranch(branch) {
  return String(branch ?? "").replace(/^refs\/heads\//u, "");
}

/** @param {unknown} value @param {number} fallback */
function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`expected non-negative integer, got '${value}'`);
  }
  return num;
}

/** @param {string} optionsJson @returns {RawOptions} */
function parseRawOptionsObject(optionsJson) {
  /** @type {unknown} */
  let parsed = {};
  if (optionsJson?.trim()) {
    try {
      parsed = JSON.parse(optionsJson);
    } catch {
      throw new Error("require-review-verdict: options-json must be valid JSON");
    }
  }
  if (!isPlainObject(parsed)) {
    throw new Error("require-review-verdict: options-json must be a JSON object");
  }
  const unknown = Object.keys(parsed).filter((k) => !ALLOWED_OPTION_KEYS.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `require-review-verdict: unsupported options-json key(s): ${unknown.join(", ")}`,
    );
  }
  return parsed;
}

/** @param {RawOptions} parsed @param {NodeJS.ProcessEnv} env */
function resolveRepository(parsed, env) {
  const repository = String(parsed.repository ?? env.GITHUB_REPOSITORY ?? "");
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(repository)) {
    throw new Error(`require-review-verdict: invalid repository '${repository}'`);
  }
  return repository;
}

/** @param {RawOptions} parsed @param {NodeJS.ProcessEnv} env */
function parseWaitOptions(parsed, env) {
  return {
    pollAttempts: parseNonNegativeInt(parsed["poll-attempts"], 1),
    pollIntervalSeconds: parseNonNegativeInt(parsed["poll-interval-seconds"], 5),
    waitBudgetSeconds: parseNonNegativeInt(
      parsed["wait-budget-seconds"] ?? env.REVIEW_WAIT_BUDGET_SECONDS,
      240,
    ),
    fallbackPollIntervalSeconds: parseNonNegativeInt(
      parsed["fallback-poll-interval-seconds"] ?? env.REVIEW_WAIT_FALLBACK_POLL_SECONDS,
      15,
    ),
    eventListenSliceSeconds: parseNonNegativeInt(
      parsed["event-listen-slice-seconds"] ?? env.REVIEW_WAIT_LISTEN_SLICE_SECONDS,
      60,
    ),
  };
}

const AFTER_CHECKS = "workflow_run";
const REVIEW_EVENTS = new Set(["pull_request", AFTER_CHECKS]);

const SHARED_WORKFLOWS = {
  "referenced-review-workflow": SHARED_REVIEW,
  "referenced-verify-workflow": DEFAULT_REFERENCED_VERIFY_WORKFLOWS,
};

/** @param {RawOptions} parsed */
function parseReviewEvent(parsed) {
  const event = String(parsed["review-event"] ?? "pull_request");
  if (!REVIEW_EVENTS.has(event)) {
    throw new Error(
      `require-review-verdict: review-event must be one of ${[...REVIEW_EVENTS].join(", ")}, got '${event}'`,
    );
  }
  return event;
}

/** @param {RawOptions} raw */
function parseReviewWorkflowOptions(raw) {
  const startsAfterChecks = parseReviewEvent(raw) === AFTER_CHECKS;
  /** @type {RawOptions} */
  const parsed = startsAfterChecks ? { ...SHARED_WORKFLOWS, ...raw } : raw;
  return {
    startsAfterChecks,
    reviewWorkflow: String(parsed["review-workflow"] ?? REVIEW_CALLER_PATH),
    referencedReviewWorkflow: String(parsed["referenced-review-workflow"] ?? ""),
    verdictCheckName: String(parsed["verdict-check-name"] ?? REVIEW_VERDICT_JOB_NAME),
    ...parseDispatchTriggerOptions(parsed),
    verdictBotLogin: String(parsed["verdict-bot-login"] ?? ""),
    verdictBotId: parseNonNegativeInt(parsed["verdict-bot-id"], 0),
    trustedActorsFile: String(parsed["trusted-actors-file"] ?? ""),
  };
}

/** @param {string} optionsJson @param {NodeJS.ProcessEnv} [env] */
export function parseOptions(optionsJson, env = process.env) {
  const parsed = parseRawOptionsObject(optionsJson);
  const repository = resolveRepository(parsed, env);
  const exemptBots = parsed["exempt-bots"] ?? [];
  if (!Array.isArray(exemptBots)) {
    throw new Error("require-review-verdict: exempt-bots must be an array");
  }
  return {
    repository,
    githubRef: String(parsed["github-ref"] ?? env.GITHUB_REF ?? ""),
    headRepo: String(parsed["head-repo"] ?? repository),
    baseRef: normalizeBranch(parsed["base-ref"] ?? ""),
    prAuthor: String(parsed["pr-author"] ?? ""),
    changedFiles: parseNonNegativeInt(parsed["changed-files"], -1),
    exempt: Boolean(parsed.exempt),
    exemptLabel: String(parsed["exempt-label"] ?? "caller-exempt"),
    exemptBots,
    allowCarriedForward: Boolean(parsed["allow-carried-forward"] ?? true),
    ...parseReviewWorkflowOptions(parsed),
    ...parseWaitOptions(parsed, env),
  };
}

/** @param {GraphAnswer} queuePayload @param {number} ownPr */
export function extractMergeQueuePrs(queuePayload, ownPr) {
  const scope = extractQueueScope(queuePayload, ownPr);
  if (!scope) return null;
  return scope.entries.map((n) => ({
    position: n.position,
    prNumber: n.pullRequest.number,
    ownPos: scope.ownPos,
  }));
}

/** @param {Dimension["provenance"]} value */
const normalizeProvenance = (value) => (value === "none" ? "" : (value ?? ""));

/** @param {Dimension} params */
export function validateDimensionVerdict({
  verdict,
  provenance,
  findings,
  exempt,
  allowCarriedForward,
  released,
  docsOnly,
}) {
  const prov = normalizeProvenance(provenance);
  if (released !== undefined) {
    const carriedForward = CARRIED_FORWARD_RE.test(prov) ? prov : "";
    const ok =
      REVIEW_ID.test(released) &&
      /^\d+$/u.test(String(findings)) &&
      (!carriedForward || allowCarriedForward) &&
      validReleasedVerdict(verdict, prov, Number(findings), docsOnly);
    return { ok, carriedForward };
  }
  if (exempt) return { ok: true, carriedForward: "" };
  if (prov.startsWith("carried-forward:")) {
    const validCarry =
      allowCarriedForward &&
      verdict === "pass" &&
      CARRIED_FORWARD_RE.test(prov) &&
      (findings === undefined || findings === "0");
    return validCarry ? { ok: true, carriedForward: prov } : { ok: false, carriedForward: "" };
  }
  if (verdict === "pass") return { ok: true, carriedForward: "" };
  if (verdict === "skip" && DETERMINISTIC_SKIP_PROVENANCES.has(prov)) {
    return { ok: true, carriedForward: "" };
  }
  return { ok: false, carriedForward: "" };
}

/** @param {unknown} body @returns {ParsedComment} */
export function parseVerdictComment(body) {
  const lines = String(body ?? "")
    .split("\n")
    .map((line) => line.replace(/\r$/u, ""));
  if (lines[0] !== VERDICT_MARKER) return null;
  const match = VERDICT_V1_RE.exec(lines[1] ?? "");
  if (!match) return { error: "tampered" };
  const tokens = (match[1] ?? "")
    .trim()
    .split(/[ \t]+/u)
    .filter(Boolean);
  if (tokens.length === 0) return { error: "tampered" };
  /** @type {Metadata} */
  const meta = {};
  for (const token of tokens) {
    if (!VERDICT_TOKEN_RE.test(token)) return { error: "tampered" };
    const eq = token.indexOf("=");
    const key = token.slice(0, eq);
    if (Object.hasOwn(meta, key)) return { error: "tampered" };
    meta[key] = token.slice(eq + 1);
  }
  return { meta };
}

/** @param {Comment[]} comments @param {string} botLogin @param {number} botId */
function findLatestTrustedComment(comments, botLogin, botId) {
  return comments
    .filter(
      (c) =>
        isPlainObject(c) &&
        c.user?.type === "Bot" &&
        c.user?.login === botLogin &&
        c.user?.id === botId &&
        String(c.body ?? "")
          .split("\n")[0]
          ?.replace(/\r$/u, "") === VERDICT_MARKER,
    )
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
    .at(-1);
}

/** @param {string} updatedAt @param {Timestamp} startedAt @param {Timestamp} completedAt */
function validateCommentTimestamp(updatedAt, startedAt, completedAt) {
  if (!startedAt || !completedAt) return "ok";
  if (!ISO_UTC_RE.test(startedAt) || !ISO_UTC_RE.test(completedAt) || !ISO_UTC_RE.test(updatedAt)) {
    return "tampered";
  }
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(completedAt);
  const updatedMs = Date.parse(updatedAt);
  if (endMs < startMs || updatedMs > endMs + 5000) return "tampered";
  if (updatedMs < startMs - 5000) return "stale";
  return "ok";
}

/** @param {Metadata} meta */
function isPassingVerdict(meta) {
  if (meta.outcome !== "pass") return false;
  return !meta.released || asksOwner(meta.code, meta.security);
}

/** @param {CommentQuery} params @returns {CommentVerdict} */
export function evaluateVerdictComment(params) {
  const {
    comments,
    headSha,
    startedAt,
    completedAt,
    botLogin,
    botId,
    exempt,
    allowCarriedForward = true,
  } = params;
  if (!Array.isArray(comments)) return { status: "unreadable" };
  if (!botLogin || !isPositiveInt(botId)) return { status: "missing" };
  const latest = findLatestTrustedComment(comments, botLogin, botId);
  if (!latest) return { status: "missing" };

  const parsed = parseVerdictComment(latest.body);
  if (!parsed || parsed.error) return { status: "tampered" };
  const { meta } = parsed;
  if (meta.sha !== headSha) return { status: "wrong_sha" };
  if (!isPassingVerdict(meta)) {
    return { status: "not_pass" };
  }
  const codeCheck = validateDimensionVerdict({
    verdict: meta.code,
    provenance: meta.code_provenance,
    findings: meta.code_findings,
    released: meta.released,
    exempt,
    allowCarriedForward,
  });
  const secCheck = validateDimensionVerdict({
    verdict: meta.security,
    provenance: meta.security_provenance,
    findings: meta.security_findings,
    docsOnly: skippedAsDocsOnly({
      verdict: meta.security ?? "",
      skip_reason: meta.security_skip_reason,
    }),
    released: meta.released,
    exempt,
    allowCarriedForward,
  });
  if (!codeCheck.ok || !secCheck.ok) return { status: "not_pass" };

  const timeStatus = validateCommentTimestamp(
    String(latest.updated_at ?? ""),
    startedAt,
    completedAt,
  );
  if (timeStatus !== "ok") return { status: timeStatus };

  const provenance = secCheck.carriedForward || codeCheck.carriedForward || "fresh";
  return { status: "valid", provenance, meta };
}

/** @param {Partial<ChangedFile>[]} files @param {ExemptBot["fileRules"]} fileRules */
function matchesFileRules(files, fileRules) {
  if (!Array.isArray(fileRules) || fileRules.length === 0) return false;
  return files.every((file) =>
    fileRules.some((rule) => {
      /** @type {(string | undefined)[] | undefined} */
      const statuses = rule.statuses;
      if (Array.isArray(statuses) && statuses.length > 0 && !statuses.includes(file.status)) {
        return false;
      }
      return (rule.filePatterns ?? []).some((pat) =>
        new RegExp(pat, "u").test(String(file.filename ?? "")),
      );
    }),
  );
}

/** @type {MatchesCommitRule} */
function matchesCommitRule(commit, rule, allowedCommitters, requireVerified) {
  const authorOk = commit.author?.id === rule.userId && commit.author?.login === rule.login;
  const committerOk = allowedCommitters.has(commit.committer?.id);
  const sigOk =
    !requireVerified ||
    (Boolean(commit.commit?.verification?.verified) &&
      commit.commit?.verification?.reason === "valid");
  return authorOk && committerOk && sigOk;
}

/** @param {BotEnvelope} params */
function matchesPrEnvelope({ rule, pr, commits, headSha, repository }) {
  if (pr.user?.login !== rule.login || pr.user?.id !== rule.userId) {
    return false;
  }
  const headRef = String(pr.head?.ref ?? "");
  if (rule.branchExact && headRef !== rule.branchExact) return false;
  if (rule.branchPrefix && !headRef.startsWith(rule.branchPrefix)) return false;
  if (pr.head?.sha !== headSha || pr.head?.repo?.full_name !== repository) {
    return false;
  }
  return (
    isPositiveInt(pr.commits) && commits.length === pr.commits && commits.at(-1)?.sha === headSha
  );
}

/** @param {BotReview} params */
export function evaluateExemptBot({ rule, pr, commits, files, headSha, repository }) {
  if (
    !isPlainObject(rule) ||
    !isPlainObject(pr) ||
    !Array.isArray(commits) ||
    !Array.isArray(files)
  ) {
    return false;
  }
  if (!matchesPrEnvelope({ rule, pr, commits, headSha, repository })) {
    return false;
  }
  const allowedCommitters = new Set(rule.allowedCommitterIds ?? [rule.userId]);
  const requireVerified = Boolean(rule.requireVerifiedCommits ?? true);
  if (!commits.every((c) => matchesCommitRule(c, rule, allowedCommitters, requireVerified))) {
    return false;
  }
  if (!isPositiveInt(pr.changed_files) || files.length !== pr.changed_files) {
    return false;
  }
  const headRef = String(pr.head?.ref ?? "");
  const fileRules = rule.branchFileRules?.[headRef] ?? rule.fileRules;
  return matchesFileRules(files, fileRules);
}
