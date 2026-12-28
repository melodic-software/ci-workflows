// @ts-check
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { TRUSTED_AUTOMATION_BOT_LOGINS } = require("#automation-core/code-hosting");

const { isPlainObject: isObject } = require("#automation-core/types");
const policyEngine = require("../../scripts/dependabot-policy/dependabot-policy-core.mjs");
const {
  TRUST_TIER_ORDER,
  WEB_FLOW_ID,
  calculateUpdateType,
  findMetadataMismatch,
  globToRegExp,
  isVerifiedDependabotCommit,
  normalizePolicyEcosystem,
  parseDependabotCommitMetadata,
  validateTrustTiers,
} = policyEngine;

const {
  CHECK_CONCLUSIONS,
  DEPENDABOT_ID,
  DEPENDABOT_REVIEW_TITLE,
  PULL_REQUEST_REVIEW_TITLE,
  GATE_REASONS,
  GATE_STATES,
  REVIEW_WORKFLOW_FILE,
} = require("./constants.cjs");
const { errorMessage, httpStatus } = require("./http-status.cjs");
const { createMergeOps } = require("./merge-ops.cjs");
const { updatesFailure } = require("./update-policy.cjs");

/** @import { ChangedFile, Failure, GateEnvironment, GateInputs, Log, ProveReview, PullComment, PullCommit, PullQuery, PullReader, PullRequest, ResolvedPolicy, ReviewOnlyEntry, ReviewRun, StandardsPolicy, TrustTiers } from "./types.ts" */
/** @import { DependencyUpdate } from "./update-policy.cjs" */
/** @typedef {{ pr: PullRequest, updates: DependencyUpdate[] | null, listCommits: () => Promise<PullCommit[]> }} PullUpdates */
/** @typedef {{ listComments?: (() => Promise<PullComment[]>) | undefined, proveReview: ProveReview }} ReviewProof */
/** @typedef {() => Promise<(ChangedFile | string)[]>} ListFiles */
/** @typedef {PullReader & { env: GateEnvironment }} GateTarget */
/** @typedef {(env: GateEnvironment) => StandardsPolicy} ReadStandards */
/** @typedef {GateTarget & { core: Log, readStandards?: ReadStandards }} GateEvent */
/** @typedef {{ inputs: GateInputs, repository: string, ecosystems: unknown, reviewOnly: ReviewOnlyEntry[] | undefined }} PolicySettings */
/** @typedef {Pick<ReviewRun, "conclusion" | "display_title" | "head_branch"> & { head_sha: string, pull_requests?: Pick<PullRequest, "number">[] }} WorkflowRun */
/** @typedef {{ issue?: { pull_request?: object, number: number }, comment?: PullComment, workflow_run?: WorkflowRun }} ReviewPayload */

const NOT_FOUND = 404;
const ACTIONS = policyEngine.POLICY_ECOSYSTEM_BY_METADATA.github_actions;

const LANE_AUTHOR = "github-actions[bot]";
const DEFAULT_VERDICT_AUTHORS = new Set([LANE_AUTHOR, ...TRUSTED_AUTOMATION_BOT_LOGINS]);
const AUTOMATION_VERDICT_MARKER = "<!-- automation-review-pull-request -->";
const AUTOMATION_VERDICT_META_RE = /^<!-- automation-review-pull-request:v1 ([^\n]+) -->$/u;
const PRE_AI_PROVENANCES = new Set(["automation-off-deterministic", "degraded-deterministic"]);

/** @param {string | null | undefined} failure @returns {string} */
function failureReason(failure) {
  return typeof failure === "string" && failure.length > 0
    ? failure
    : GATE_REASONS.NO_FAILURE_REASON;
}

/** @param {PullRequest} pr @param {DependencyUpdate[]} updates */
function metadataMismatch(pr, updates) {
  const mismatch = findMetadataMismatch(pr, updates);
  if (mismatch === null) return "";
  if (mismatch.kind === "missing-versions") {
    return `${mismatch.dependencyName} has no from or to version in the metadata`;
  }
  if (mismatch.kind === "unclaimed") {
    return `the title, table and Updates lines do not name ${mismatch.entry}`;
  }
  return `the metadata does not include ${mismatch.entry}, which the title, a table row or an Updates line names`;
}

/** @param {string | undefined} text @returns {unknown} */
function parseJson(text) {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return undefined;
  }
}

const STANDARDS_POLICY_PATH = "components/dependabot-policy/policy.json";
const AUTOMATION_CONFIG_PATH = "automation.json";
const TRUSTED_ACTORS_PATH = "components/trusted-actors/trusted-actors.json";
const SOURCE_CONTROL_PATH = "docs/conventions/source-control.yaml";
const DOWNLOAD_STANDARDS = path.join(__dirname, "..", "download-standards");

/** @param {string} text */
function hasAutomationStandardsRepository(text) {
  const parsed = parseJson(text);
  return (
    isObject(parsed) &&
    isObject(parsed.conventions) &&
    parsed.conventions.standardsRepository !== undefined
  );
}

/** @param {string} sourceControl */
function standardsNamed(sourceControl) {
  try {
    execFileSync("bash", [path.join(DOWNLOAD_STANDARDS, "named.sh")], {
      input: sourceControl,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return {};
  } catch (error) {
    const stderr = isObject(error) ? String(error.stderr ?? "").trim() : "";
    return {
      failure: `${stderr || errorMessage(error)}, so no dependabot policy is read`,
    };
  }
}

/** @param {NodeJS.ProcessEnv} env @returns {StandardsPolicy} */
function readStandardsPolicy(env) {
  try {
    const checkout = execFileSync("bash", [path.join(DOWNLOAD_STANDARDS, "checkout.sh")], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }).trim();
    return {
      text: fs.readFileSync(path.join(checkout, STANDARDS_POLICY_PATH), "utf8"),
      actorsFile: path.join(checkout, TRUSTED_ACTORS_PATH),
    };
  } catch (error) {
    return {
      failure: `the standards ${STANDARDS_POLICY_PATH} could not be read: ${errorMessage(error)}`,
    };
  }
}

const DEFAULT_PUBLISHER_ALLOWLIST = ["actions/*", "github/*", "anthropics/*"];

/** @param {unknown} value @returns {value is string[]} */
const isGlobList = (value) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0);
/** @param {unknown} value @returns {value is string[]} */
const isStringList = (value) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** @param {string | undefined} raw */
function isEmptyOrLegacyDefaultAllowlist(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed === "") return true;
  const parsed = parseJson(trimmed);
  return JSON.stringify(parsed) === JSON.stringify(DEFAULT_PUBLISHER_ALLOWLIST);
}

/** @param {ReviewOnlyEntry[]} policyReviewOnly @param {string} repository */
function scopePolicyReviewOnly(policyReviewOnly, repository) {
  return policyReviewOnly.filter(
    (entry) => entry.repository.toLowerCase() === repository.toLowerCase(),
  );
}

/** @param {unknown} entry @returns {entry is ReviewOnlyEntry} */
function isValidReviewOnlyEntry(entry) {
  return (
    isObject(entry) &&
    typeof entry.repository === "string" &&
    typeof entry.dependency === "string" &&
    (entry.ecosystem === undefined || typeof entry.ecosystem === "string") &&
    (entry.directory === undefined || typeof entry.directory === "string")
  );
}

/** @param {unknown} value @returns {value is TrustTiers} */
const isTrustTiers = (value) => validateTrustTiers(value);

/** @param {GateInputs} inputs @param {string} policyText @param {string} repository @returns {ResolvedPolicy} */
function resolvePolicyInputs(inputs, policyText, repository) {
  const parsed = parseJson(policyText);
  const policy = isObject(parsed) ? parsed : {};
  const autoMerge = isObject(policy.autoMerge) ? policy.autoMerge : undefined;
  const ecosystems = autoMerge?.ecosystems;
  const policyReviewOnly = autoMerge?.reviewOnly ?? [];
  const reviewOnly =
    Array.isArray(policyReviewOnly) && policyReviewOnly.every(isValidReviewOnlyEntry)
      ? policyReviewOnly
      : undefined;
  const settings = { inputs, repository, ecosystems, reviewOnly };
  return isObject(policy.trustTiers)
    ? resolveV3PolicyInputs(settings, policy.trustTiers)
    : resolveV2PolicyInputs(settings, autoMerge?.publishers, policy.fastTrack ?? {});
}

/** @param {PolicySettings} settings @param {unknown} trustTiers @returns {ResolvedPolicy} */
function resolveV3PolicyInputs({ inputs, repository, ecosystems, reviewOnly }, trustTiers) {
  if (!isTrustTiers(trustTiers) || !isGlobList(ecosystems) || !reviewOnly) {
    return {
      failure: `the standards ${STANDARDS_POLICY_PATH} is not a readable dependabot policy (trustTiers, autoMerge.ecosystems, reviewOnly)`,
    };
  }
  const actionGlobs = TRUST_TIER_ORDER.flatMap(
    (tierName) => trustTiers[tierName]?.ecosystems?.[ACTIONS] ?? [],
  );
  const ownGlobs = Object.values(trustTiers.own.ecosystems).flat();
  const usePolicySsot = isEmptyOrLegacyDefaultAllowlist(inputs.publisherAllowlist);
  /** @type {GateInputs} */
  const resolved = {
    ...inputs,
    policyVersion: 3,
    repository,
    trustTiers,
    ecosystems: ecosystems.map((name) => normalizePolicyEcosystem(name)),
    ownGlobs,
    policyReviewOnly: scopePolicyReviewOnly(reviewOnly, repository),
    publisherAllowlistOverride: !usePolicySsot,
    publisherAllowlist: usePolicySsot
      ? JSON.stringify([...new Set(actionGlobs)])
      : inputs.publisherAllowlist,
  };
  return { inputs: resolved };
}

/** @param {PolicySettings} settings @param {unknown} publishers @param {unknown} fastTrack @returns {ResolvedPolicy} */
function resolveV2PolicyInputs(
  { inputs, repository, ecosystems, reviewOnly },
  publishers,
  fastTrack,
) {
  const actions = isObject(fastTrack) ? (fastTrack[ACTIONS] ?? []) : [];
  const own = isObject(fastTrack) ? (fastTrack.own ?? []) : [];
  if (
    !isObject(publishers) ||
    !isGlobList(ecosystems) ||
    !reviewOnly ||
    !isObject(fastTrack) ||
    !isGlobList(actions) ||
    !isGlobList(own)
  ) {
    return {
      failure: `the standards ${STANDARDS_POLICY_PATH} is not a readable dependabot policy (autoMerge.publishers, ecosystems, reviewOnly, fastTrack)`,
    };
  }
  let { publisherAllowlist } = inputs;
  if (isEmptyOrLegacyDefaultAllowlist(publisherAllowlist)) {
    const auto = Object.keys(publishers).filter(
      (publisher) => isObject(publishers[publisher]) && publishers[publisher].tier === "auto",
    );
    publisherAllowlist = JSON.stringify([...new Set([...auto, ...actions, ...own])]);
  }
  return {
    inputs: {
      ...inputs,
      policyVersion: 2,
      repository,
      ecosystems: ecosystems.map((name) => normalizePolicyEcosystem(name)),
      ownGlobs: own,
      policyReviewOnly: scopePolicyReviewOnly(reviewOnly, repository),
      publisherAllowlist,
    },
  };
}

/** @param {string} headSha @param {string | undefined} body */
function parseAutomationVerdictMeta(headSha, body) {
  const [marker, line] = String(body ?? "").split(/\r?\n/u);
  if (!line || marker !== AUTOMATION_VERDICT_MARKER) return null;
  const fields = AUTOMATION_VERDICT_META_RE.exec(line)?.[1];
  if (!fields) return null;
  /** @type {Record<string, string>} */
  const meta = {};
  for (const token of fields.split(/\s+/u)) {
    const eq = token.indexOf("=");
    if (eq > 0) meta[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return meta.sha === headSha ? meta : null;
}

/** @param {Record<string, string>} meta */
function isCleanVerdictMeta(meta) {
  if (meta?.outcome !== GATE_STATES.PASS) return false;
  for (const prefix of ["code", "security"]) {
    if (
      meta[prefix] !== GATE_STATES.PASS ||
      meta[`${prefix}_findings`] !== "0" ||
      PRE_AI_PROVENANCES.has(meta[`${prefix}_provenance`] ?? "none")
    ) {
      return false;
    }
  }
  return true;
}

/** @param {string} raw @returns {{ list: string[] } | Failure} */
function parseVerdictAuthorsString(raw) {
  const trimmed = raw.trim();
  if (trimmed === "") return { list: [] };
  if (!trimmed.startsWith("[")) return { list: trimmed.split(/[\s,]+/u) };
  const parsed = parseJson(trimmed);
  if (!isStringList(parsed)) {
    return { failure: "the verdict-authors input is not a JSON array of strings" };
  }
  return { list: parsed };
}

/** @param {unknown} configured @returns {{ authors: Set<string> } | Failure} */
function parseVerdictAuthorsInput(configured) {
  if (configured === undefined || configured === null) {
    return { authors: DEFAULT_VERDICT_AUTHORS };
  }
  /** @type {string[]} */
  let list;
  if (configured instanceof Set || Array.isArray(configured)) {
    const entries = [...configured];
    if (!isStringList(entries)) {
      return { failure: "the verdict-authors input must contain only strings" };
    }
    list = entries;
  } else if (typeof configured === "string") {
    const parsed = parseVerdictAuthorsString(configured);
    if ("failure" in parsed) return parsed;
    list = parsed.list;
  } else {
    return { failure: "the verdict-authors input must be a string or array of strings" };
  }
  const normalized = list.map((entry) => entry.trim()).filter(Boolean);
  return {
    authors:
      normalized.length === 0 ? DEFAULT_VERDICT_AUTHORS : new Set([LANE_AUTHOR, ...normalized]),
  };
}

/** @param {unknown} configured */
function resolveVerdictAuthors(configured) {
  const parsed = parseVerdictAuthorsInput(configured);
  if ("failure" in parsed) throw new Error(failureReason(parsed.failure));
  return parsed.authors;
}

/** @param {PullComment[]} comments @param {string} headSha @param {unknown} [verdictAuthors] */
function readAiVerdicts(comments, headSha, verdictAuthors) {
  if (!Array.isArray(comments) || !headSha) return [];
  const allowedAuthors = resolveVerdictAuthors(verdictAuthors);
  return comments
    .filter((comment) => {
      const login = comment?.user?.login;
      return login !== undefined && allowedAuthors.has(login);
    })
    .map((comment) => parseAutomationVerdictMeta(headSha, comment.body))
    .filter((meta) => meta !== null);
}

/** @param {Parameters<typeof import("./prove-review.mjs").proveReview>[0]} target */
async function proveDependabotReview(target) {
  const { proveReview } = await import("./prove-review.mjs");
  return proveReview(target);
}

/** @param {GateInputs} inputs */
function readAllowlist(inputs) {
  if (isObject(inputs.trustTiers) && !inputs.publisherAllowlistOverride) return { allowlist: null };
  const publishers = parseJson(inputs.publisherAllowlist);
  return isGlobList(publishers)
    ? { allowlist: publishers.map((glob) => globToRegExp(glob, "u")) }
    : { failure: "the publisher-allowlist input is not a JSON array of non-empty globs" };
}

/** @param {PullCommit[]} commits @param {string} headSha */
function commitsFailure(commits, headSha) {
  if (commits.length === 0 || commits.at(-1)?.sha !== headSha) {
    return "the PR head moved after this event";
  }
  const unverified = commits.find((commit) => !isVerifiedDependabotCommit(commit));
  return unverified ? `commit ${unverified.sha} is not a verified Dependabot commit` : "";
}

/** @param {ReviewProof & { reason: string, headSha: string, verdictAuthors: Set<string> }} proof */
async function aiReviewFailure({ reason, headSha, listComments, proveReview, verdictAuthors }) {
  const comments = listComments ? await listComments() : [];
  const unproven = readAiVerdicts(comments, headSha, verdictAuthors).every(isCleanVerdictMeta)
    ? await proveReview()
    : "a verdict comment on this commit is not clean";
  return unproven ? `${reason} and awaits a clean AI review verdict: ${unproven}` : "";
}

/** @param {(ChangedFile | string)[]} files */
function extractChangedFilePaths(files) {
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    if (typeof file === "string") return file.length > 0 ? [file] : [];
    return [file?.filename, file?.previous_filename].filter(
      /** @returns {entry is string} */
      (entry) => typeof entry === "string" && entry.length > 0,
    );
  });
}

/** @param {GateInputs} inputs @param {ListFiles | undefined} listFiles */
async function resolveChangedFilePaths(inputs, listFiles) {
  if (Array.isArray(inputs.changedFilePaths)) return inputs.changedFilePaths;
  const needsFilePaths =
    typeof listFiles === "function" &&
    Array.isArray(inputs.policyReviewOnly) &&
    inputs.policyReviewOnly.some((entry) => Boolean(entry.directory));
  if (!needsFilePaths) return [];
  return extractChangedFilePaths(await listFiles());
}

/** @param {PullUpdates & ReviewProof & { inputs: GateInputs, listFiles?: ListFiles }} options @returns {Promise<string>} */
async function gateFailure({
  pr,
  updates,
  listCommits,
  listComments,
  listFiles,
  proveReview,
  inputs,
}) {
  if (pr?.user?.id !== DEPENDABOT_ID) return GATE_REASONS.NOT_DEPENDABOT;
  if (!Array.isArray(updates) || updates.length === 0) return "no updated dependencies";
  const reviewOnly = parseJson(inputs.reviewOnly);
  if (!isStringList(reviewOnly)) {
    return "the review-only-dependencies input is not a JSON array of names";
  }
  const parsed = parseVerdictAuthorsInput(inputs.verdictAuthors);
  if ("failure" in parsed) return failureReason(parsed.failure);
  const publishers = readAllowlist(inputs);
  if ("failure" in publishers) return failureReason(publishers.failure);
  const changedFilePaths = await resolveChangedFilePaths(inputs, listFiles);
  const effectiveInputs = changedFilePaths.length > 0 ? { ...inputs, changedFilePaths } : inputs;
  /** @type {string[]} */
  const aiReviewReasons = [];
  const contentFailure =
    updatesFailure(updates, {
      inputs: effectiveInputs,
      reviewOnly,
      allowlist: publishers.allowlist,
      own: (inputs.ownGlobs ?? []).map((glob) => globToRegExp(glob, "u")),
      packageAutoMerge: inputs.packageAutoMerge === "true",
      aiReviewReasons,
    }) || metadataMismatch(pr, updates);
  if (contentFailure) return contentFailure;
  const headSha = pr.head?.sha;
  const unverified = commitsFailure(await listCommits(), headSha);
  const [reason] = aiReviewReasons;
  if (unverified || reason === undefined) return unverified;
  return aiReviewFailure({
    reason,
    headSha,
    listComments,
    proveReview,
    verdictAuthors: parsed.authors,
  });
}

const BUILD_METADATA_RE = /\+[0-9A-Za-z.-]+$/u;

/** @param {string | undefined} message @param {string} branch */
function parseCommitMetadata(message, branch) {
  /** @type {DependencyUpdate[] | null} */
  const parsed = parseDependabotCommitMetadata(message, branch);
  if (parsed === null) return null;
  return parsed.map((entry) => {
    if (
      entry.updateType ||
      (!BUILD_METADATA_RE.test(entry.prevVersion) && !BUILD_METADATA_RE.test(entry.newVersion))
    ) {
      return entry;
    }
    const prev = entry.prevVersion.replace(BUILD_METADATA_RE, "");
    const next = entry.newVersion.replace(BUILD_METADATA_RE, "");
    const inferred = calculateUpdateType(prev, next);
    return inferred ? { ...entry, updateType: inferred } : entry;
  });
}

/** @template Env @param {PullReader & { pr: { base: { sha: string } }, env: Env, readStandards: (env: Env) => StandardsPolicy }} options @returns {Promise<StandardsPolicy>} */
async function readBasePolicy({ github, context, pr, env, readStandards }) {
  /** @param {string} file @returns {Promise<{ content: string } | Failure>} */
  async function readConfig(file) {
    let content = "";
    try {
      const { data } = await github.rest.repos.getContent({
        ...context.repo,
        path: file,
        ref: pr.base.sha,
        mediaType: { format: "raw" },
      });
      content = String(data);
    } catch (error) {
      if (httpStatus(error) !== NOT_FOUND) {
        return { failure: `${file} could not be read at the base: ${errorMessage(error)}` };
      }
    }
    return { content };
  }
  const automation = await readConfig(AUTOMATION_CONFIG_PATH);
  if ("failure" in automation) return automation;
  const config = hasAutomationStandardsRepository(automation.content)
    ? automation
    : await readConfig(SOURCE_CONTROL_PATH);
  if ("failure" in config) return config;
  const named = standardsNamed(config.content);
  return "failure" in named ? { failure: failureReason(named.failure) } : readStandards(env);
}

/** @param {Pick<GateEvent, "github" | "context" | "core"> & { pr: PullRequest, reason: string }} outcome */
async function applyGateOutcome({ github, context, core, pr, reason }) {
  const ops = createMergeOps(github);
  if (reason !== "") {
    core.notice(`Auto-merge not armed: ${failureReason(reason)}.`);
    if (pr.auto_merge) {
      await ops.disarm(pr.node_id);
      core.notice("Disarmed the auto-merge armed on an earlier head.");
    }
    return;
  }
  try {
    await ops.armSquash({ id: pr.node_id, head: pr.head.sha });
  } catch (error) {
    const message = errorMessage(error);
    if (/is in clean status/iu.test(message)) {
      await github.rest.pulls.merge({
        ...context.repo,
        pull_number: pr.number,
        merge_method: "squash",
        sha: pr.head.sha,
      });
      core.info(`Squash-merged #${pr.number} at ${pr.head.sha} directly (PR is in clean status).`);
      return;
    }
    if (!/is in unstable status/iu.test(message)) throw error;
    core.warning(`Could not arm auto-merge on #${pr.number}: ${message}`);
    return;
  }
  core.info(`Armed squash auto-merge on #${pr.number} at ${pr.head.sha}.`);
}

/** @param {PullQuery} target */
function listPrComments({ github, context, pullNumber }) {
  if (!github?.rest?.issues?.listComments) return async () => [];
  return () =>
    github.paginate(github.rest.issues.listComments, {
      ...context.repo,
      issue_number: pullNumber,
      per_page: 100,
    });
}

/** @param {PullQuery} target */
function listPrCommits({ github, context, pullNumber }) {
  return github.paginate(github.rest.pulls.listCommits, {
    ...context.repo,
    pull_number: pullNumber,
    per_page: 100,
  });
}

/** @param {PullQuery} target */
async function listPrChangedFilePaths({ github, context, pullNumber }) {
  if (!github?.rest?.pulls?.listFiles) return [];
  const files = await github.paginate(github.rest.pulls.listFiles, {
    ...context.repo,
    pull_number: pullNumber,
    per_page: 100,
  });
  return extractChangedFilePaths(files);
}

/** @param {GateEnvironment} env */
const callerInputs = (env) => ({
  publisherAllowlist: env.PUBLISHER_ALLOWLIST,
  packageAutoMerge: env.PACKAGE_AUTO_MERGE,
  reviewOnly: env.REVIEW_ONLY_DEPENDENCIES,
});

/** @param {GateTarget & PullUpdates & { readStandards: ReadStandards }} target */
async function gateAtBase({ github, context, pr, env, readStandards, updates, listCommits }) {
  const policy = await readBasePolicy({
    github,
    context,
    pr,
    env,
    readStandards,
  });
  if ("failure" in policy) return failureReason(policy.failure);
  const resolved = resolvePolicyInputs(
    callerInputs(env),
    policy.text,
    `${context.repo.owner}/${context.repo.repo}`,
  );
  if ("failure" in resolved) return failureReason(resolved.failure);
  return gateFailure({
    pr,
    updates,
    listCommits,
    listComments: listPrComments({ github, context, pullNumber: pr.number }),
    listFiles: () => listPrChangedFilePaths({ github, context, pullNumber: pr.number }),
    proveReview: () => proveDependabotReview({ github, repo: context.repo, pr }),
    inputs: resolved.inputs,
  });
}

/** @param {GateEvent & { context: { payload: { pull_request: PullRequest } } }} options */
async function runEvent({ github, context, core, env, readStandards = readStandardsPolicy }) {
  const pr = context.payload.pull_request;
  async function eventFailure() {
    if (pr.user?.id !== DEPENDABOT_ID) return GATE_REASONS.NOT_DEPENDABOT;
    if (env.SENDER_ID !== String(DEPENDABOT_ID)) return "this event was not sent by Dependabot";
    if (env.METADATA_OUTCOME !== CHECK_CONCLUSIONS.SUCCESS)
      return "fetching the Dependabot metadata failed";
    const updates = parseJson(env.UPDATED_DEPENDENCIES_JSON || "");
    if (updates === undefined) return "the Dependabot metadata is not valid JSON";
    return gateAtBase({
      github,
      context,
      pr,
      env,
      readStandards,
      updates: Array.isArray(updates) ? updates : null,
      listCommits: () => listPrCommits({ github, context, pullNumber: pr.number }),
    });
  }

  const reason = await eventFailure();
  await applyGateOutcome({ github, context, core, pr, reason });
}

/** @param {GateTarget & { context: { payload?: ReviewPayload } }} options */
async function resolveTargetPullRequest({ github, context, env }) {
  /** @param {number} pullNumber */
  const getPull = async (pullNumber) => {
    const { data } = await github.rest.pulls.get({
      ...context.repo,
      pull_number: pullNumber,
    });
    return data;
  };
  const explicitNumber = Number.parseInt(String(env.PR_NUMBER ?? "").trim(), 10);
  if (Number.isInteger(explicitNumber) && explicitNumber > 0) {
    return getPull(explicitNumber);
  }
  const issue = context.payload?.issue;
  if (issue?.pull_request && Number.isInteger(issue.number)) {
    const commentAuthor = context.payload?.comment?.user?.login;
    if (commentAuthor && commentAuthor !== LANE_AUTHOR) return null;
    return getPull(issue.number);
  }
  const workflowRun = context.payload?.workflow_run;
  if (workflowRun?.conclusion !== CHECK_CONCLUSIONS.SUCCESS) return null;
  const listedPr = workflowRun.pull_requests?.[0]?.number;
  if (listedPr !== undefined && Number.isInteger(listedPr)) {
    return getPull(listedPr);
  }
  return findWorkflowRunPullRequest({ github, context }, workflowRun);
}

/** @param {PullReader} reader @param {WorkflowRun} workflowRun */
async function findWorkflowRunPullRequest({ github, context }, workflowRun) {
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...context.repo,
    state: GATE_STATES.OPEN,
    per_page: 100,
  });
  const reviewedSha = String(workflowRun.display_title ?? "").replace(DEPENDABOT_REVIEW_TITLE, "");
  return (
    pulls.find(
      (candidate) =>
        candidate.user?.id === DEPENDABOT_ID &&
        ([workflowRun.head_sha, reviewedSha].includes(candidate.head?.sha) ||
          candidate.head?.ref === workflowRun.head_branch),
    ) ?? null
  );
}

/** @param {GateEvent & { context: { payload?: ReviewPayload } }} options */
async function runReviewEvent({ github, context, core, env, readStandards = readStandardsPolicy }) {
  const pr = await resolveTargetPullRequest({ github, context, env });
  if (pr?.state !== GATE_STATES.OPEN || pr.user?.id !== DEPENDABOT_ID) {
    core.notice("Auto-merge review trigger skipped: no matching open Dependabot PR.");
    return;
  }
  const commits = await listPrCommits({
    github,
    context,
    pullNumber: pr.number,
  });
  const updates = parseCommitMetadata(commits.at(-1)?.commit?.message, pr.head?.ref);
  const reason =
    updates === null
      ? GATE_REASONS.NO_METADATA
      : await gateAtBase({
          github,
          context,
          pr,
          env,
          readStandards,
          updates,
          listCommits: async () => commits,
        });
  await applyGateOutcome({ github, context, core, pr, reason });
}

module.exports = {
  DEPENDABOT_ID,
  DEPENDABOT_REVIEW_TITLE,
  PULL_REQUEST_REVIEW_TITLE,
  PRE_AI_PROVENANCES,
  REVIEW_WORKFLOW_FILE,
  AUTOMATION_CONFIG_PATH,
  SOURCE_CONTROL_PATH,
  hasAutomationStandardsRepository,
  STANDARDS_POLICY_PATH,
  TRUSTED_ACTORS_PATH,
  WEB_FLOW_ID,
  callerInputs,
  failureReason,
  gateFailure,
  listPrChangedFilePaths,
  listPrComments,
  listPrCommits,
  parseCommitMetadata,
  proveDependabotReview,
  readAiVerdicts,
  resolveVerdictAuthors,
  readBasePolicy,
  readStandardsPolicy,
  resolvePolicyInputs,
  runEvent,
  runReviewEvent,
  standardsNamed,
};
