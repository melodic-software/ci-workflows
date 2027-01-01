// @ts-check
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { isPlainObject: isObject } = require("#automation-core/types");
const policyEngine = require("../../scripts/dependabot-policy/dependabot-policy-core.mjs");
const {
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
  DEPENDABOT_ID,
  DEPENDABOT_REVIEW_TITLE,
  PULL_REQUEST_REVIEW_TITLE,
  GATE_REASONS,
  REVIEW_WORKFLOW_FILE,
} = require("./constants.cjs");
const { errorMessage, httpStatus } = require("./http-status.cjs");
const { updatesFailure } = require("./update-policy.cjs");

/** @import { CallerInputs, ChangedFile, Failure, GateEnvironment, GateInputs, ProveReview, PullCommit, PullQuery, PullReader, PullRequest, ResolvedPolicy, ReviewOnlyEntry, StandardsPolicy, TrustTiers } from "./types.ts" */
/** @import { DependencyUpdate } from "./update-policy.cjs" */
/** @typedef {{ pr: PullRequest, updates: DependencyUpdate[] | null, listCommits: () => Promise<PullCommit[]> }} PullUpdates */
/** @typedef {() => Promise<(ChangedFile | string)[]>} ListFiles */
/** @typedef {PullReader & { env: GateEnvironment }} GateTarget */
/** @typedef {(env: GateEnvironment) => StandardsPolicy} ReadStandards */

const NOT_FOUND = 404;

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
    return { failure: `${stderr || errorMessage(error)}, so no dependabot policy is read` };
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

/** @param {unknown} value @returns {value is ReviewOnlyEntry[]} */
const isReviewOnlyList = (value) => Array.isArray(value) && value.every(isValidReviewOnlyEntry);

/** @param {unknown} value @returns {value is TrustTiers} */
const isTrustTiers = (value) => validateTrustTiers(value);

/** @param {CallerInputs} inputs @param {string} policyText @param {string} repository @returns {ResolvedPolicy} */
function resolvePolicyInputs(inputs, policyText, repository) {
  const parsed = parseJson(policyText);
  const policy = isObject(parsed) ? parsed : {};
  const autoMerge = isObject(policy.autoMerge) ? policy.autoMerge : {};
  const { trustTiers } = policy;
  const { ecosystems } = autoMerge;
  const reviewOnly = autoMerge.reviewOnly ?? [];
  if (!isTrustTiers(trustTiers) || !isGlobList(ecosystems) || !isReviewOnlyList(reviewOnly)) {
    return {
      failure: `the standards ${STANDARDS_POLICY_PATH} is not a readable dependabot policy (trustTiers, autoMerge.ecosystems, reviewOnly)`,
    };
  }
  return {
    inputs: {
      ...inputs,
      repository,
      trustTiers,
      ecosystems: ecosystems.map((name) => normalizePolicyEcosystem(name)),
      policyReviewOnly: scopePolicyReviewOnly(reviewOnly, repository),
    },
  };
}

/** @param {Parameters<typeof import("./prove-review.mjs").proveReview>[0]} target */
async function proveDependabotReview(target) {
  const { proveReview } = await import("./prove-review.mjs");
  return proveReview(target);
}

/** @param {GateInputs} inputs */
function readAllowlist(inputs) {
  if (isEmptyOrLegacyDefaultAllowlist(inputs.publisherAllowlist)) return { allowlist: null };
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

/** @param {PullUpdates & { proveReview: ProveReview, inputs: GateInputs, listFiles?: ListFiles }} options @returns {Promise<string>} */
async function gateFailure({ pr, updates, listCommits, listFiles, proveReview, inputs }) {
  if (pr?.user?.id !== DEPENDABOT_ID) return GATE_REASONS.NOT_DEPENDABOT;
  if (!Array.isArray(updates) || updates.length === 0) return "no updated dependencies";
  const reviewOnly = parseJson(inputs.reviewOnly);
  if (!isStringList(reviewOnly)) {
    return "the review-only-dependencies input is not a JSON array of names";
  }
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
      packageAutoMerge: inputs.packageAutoMerge === "true",
      aiReviewReasons,
    }) || metadataMismatch(pr, updates);
  if (contentFailure) return contentFailure;
  const unverified = commitsFailure(await listCommits(), pr.head?.sha);
  const [reason] = aiReviewReasons;
  if (unverified || reason === undefined) return unverified;
  const unproven = await proveReview();
  return unproven ? `${reason} and awaits a clean AI review verdict: ${unproven}` : "";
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

/** @param {GateTarget & PullUpdates & { readStandards: ReadStandards, proveReview: ProveReview }} target */
async function gateAtBase({
  github,
  context,
  pr,
  env,
  readStandards,
  updates,
  listCommits,
  proveReview,
}) {
  const policy = await readBasePolicy({ github, context, pr, env, readStandards });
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
    listFiles: () => listPrChangedFilePaths({ github, context, pullNumber: pr.number }),
    proveReview,
    inputs: resolved.inputs,
  });
}

module.exports = {
  DEPENDABOT_ID,
  DEPENDABOT_REVIEW_TITLE,
  PULL_REQUEST_REVIEW_TITLE,
  REVIEW_WORKFLOW_FILE,
  AUTOMATION_CONFIG_PATH,
  SOURCE_CONTROL_PATH,
  hasAutomationStandardsRepository,
  STANDARDS_POLICY_PATH,
  TRUSTED_ACTORS_PATH,
  WEB_FLOW_ID,
  failureReason,
  gateAtBase,
  gateFailure,
  listPrChangedFilePaths,
  listPrComments,
  listPrCommits,
  parseCommitMetadata,
  proveDependabotReview,
  readBasePolicy,
  readStandardsPolicy,
  resolvePolicyInputs,
  standardsNamed,
};
