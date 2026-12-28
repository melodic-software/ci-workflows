// @ts-check
"use strict";

const { isPlainObject } = require("#automation-core/types");
const policyEngine = require("../../scripts/dependabot-policy/dependabot-policy-core.mjs");
const {
  PACKAGE_ECOSYSTEMS,
  breaksBelowOne,
  classifyUpdateKind,
  globToRegExp,
  normalizePolicyEcosystem,
  normalizeRepoPath,
  resolveDependencyTier,
} = policyEngine;
const { GATE_STATES } = require("./constants.cjs");

/** @import { GateInputs, ReviewOnlyEntry, TrustTiers } from "./types.ts" */
/** @typedef {{ dependencyName: string, packageEcosystem: string, updateType: string, prevVersion: string, newVersion: string, directory?: string }} DependencyUpdate */
/** @typedef {{ inputs: GateInputs, reviewOnly: string[], allowlist: RegExp[] | null, own: RegExp[], packageAutoMerge: boolean, aiReviewReasons: string[] }} UpdateRules */
/** @typedef {{ update: DependencyUpdate, name: string, ecosystem: string }} Candidate */
/** @typedef {{ repository: string, ecosystem: string, dependency: string, filePaths?: string[] | undefined }} ReviewScope */

/** @type {{ matchesReviewOnlyEntry(entry: ReviewOnlyEntry, scope: ReviewScope): boolean }} */
const { matchesReviewOnlyEntry } = policyEngine;

const ACTIONS = policyEngine.POLICY_ECOSYSTEM_BY_METADATA.github_actions;

const UPDATE_TYPES = new Set(["version-update:semver-patch", "version-update:semver-minor"]);

/** @param {string} filePath @param {string} want */
function pathAtOrBelowDirectory(filePath, want) {
  if (want === "") return true;
  const normalized = normalizeRepoPath(filePath);
  if (normalized === want || normalized.startsWith(`${want}/`)) return true;
  if (!/[*?]/u.test(want)) return false;
  const parts = normalized.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    if (globToRegExp(want, "u").test(parts.slice(0, i).join("/"))) return true;
  }
  return false;
}

/** @param {ReviewOnlyEntry} entry @param {ReviewScope & { directory: string | undefined, filePaths: string[] }} scope */
function matchesScopedReviewOnly(
  entry,
  { repository, ecosystem, dependency, directory, filePaths },
) {
  if (matchesReviewOnlyEntry(entry, { repository, ecosystem, dependency, filePaths })) {
    return true;
  }
  if (!entry.directory || filePaths.length === 0) return false;
  if (
    !matchesReviewOnlyEntry(
      { ...entry, directory: undefined },
      { repository, ecosystem, dependency },
    )
  ) {
    return false;
  }
  const want = String(entry.directory).replace(/^\/+|\/+$/gu, "");
  if (typeof directory === "string" && directory.replace(/^\/+|\/+$/gu, "") === want) {
    return true;
  }
  return filePaths.some((filePath) => pathAtOrBelowDirectory(filePath, want));
}

/** @param {Candidate} candidate @param {UpdateRules} rules */
function reviewOnlyReason({ update, name, ecosystem }, { reviewOnly, inputs }) {
  const reason = `${name} is a review-only dependency`;
  if (reviewOnly.includes(name)) return reason;
  const policyEntries = Array.isArray(inputs.policyReviewOnly) ? inputs.policyReviewOnly : [];
  const filePaths = Array.isArray(inputs.changedFilePaths) ? inputs.changedFilePaths : [];
  const matches = policyEntries.some((entry) =>
    matchesScopedReviewOnly(entry, {
      repository: inputs.repository ?? entry.repository,
      ecosystem,
      dependency: name,
      directory: update?.directory,
      filePaths,
    }),
  );
  return matches ? reason : "";
}

/** @param {Candidate} candidate @param {UpdateRules} rules @param {string} unsupported */
function publisherOrPackageFailure(
  { name, ecosystem },
  { allowlist, packageAutoMerge },
  unsupported,
) {
  if (ecosystem === ACTIONS) {
    if (allowlist && !allowlist.some((pattern) => pattern.test(name))) {
      return `${name} is not an allowlisted publisher`;
    }
  } else if (!PACKAGE_ECOSYSTEMS.has(ecosystem)) {
    return unsupported;
  } else if (!packageAutoMerge) {
    return `${name} is a package update and this repository turned package auto-merge off`;
  }
  return "";
}

/** @param {Candidate} candidate @param {UpdateRules} rules */
function evaluateV2Update(candidate, rules) {
  const { update, name } = candidate;
  const reviewReason = reviewOnlyReason(candidate, rules);
  if (reviewReason) return reviewReason;
  const failure = publisherOrPackageFailure(
    candidate,
    rules,
    `${name} is not a GitHub Actions, npm, pip, uv, NuGet, dotnet-sdk, gomod or Docker update`,
  );
  if (failure) return failure;
  if (!UPDATE_TYPES.has(update?.updateType)) return `${name} is not a patch or minor update`;
  const isOwn = rules.own.some((pattern) => pattern.test(name));
  return breaksBelowOne(update, isOwn) ? `${name} changes its minor version below 1.0` : "";
}

/** @param {Candidate} candidate @param {UpdateRules} rules @param {TrustTiers} tiers */
function evaluateV3Update(candidate, rules, tiers) {
  const { update, name, ecosystem } = candidate;
  const { aiReviewReasons } = rules;
  const failure = publisherOrPackageFailure(
    candidate,
    rules,
    `${name} is not a supported auto-merge ecosystem update`,
  );
  if (failure) return failure;
  const tierName = resolveDependencyTier(tiers, ecosystem, name);
  const tierConfig = tiers[tierName];
  if (!tierConfig) throw new Error(`Unknown trust tier: ${tierName}`);
  const updateKind = classifyUpdateKind(update);
  if (!updateKind) return `${name} is not a patch, minor, or major semver update`;
  const reviewReason = reviewOnlyReason(candidate, rules);
  if (reviewReason) {
    aiReviewReasons.push(reviewReason);
    return "";
  }
  if (updateKind === "major") {
    if (tierConfig.majorGate === GATE_STATES.AI_REVIEW) {
      aiReviewReasons.push(`${name} is a major update`);
      return "";
    }
    if (tierConfig.majorGate === "none") return "";
    return `${name} is a major update requiring human review`;
  }
  if (tierConfig.autoMergeUpdates.includes(updateKind)) {
    return "";
  }
  if (tierConfig.nonMajorGate === GATE_STATES.AI_REVIEW) {
    aiReviewReasons.push(`${name} is a ${tierName} update`);
    return "";
  }
  return `${name} is a ${tierName} update requiring human review`;
}

/** @param {DependencyUpdate} update @param {UpdateRules} rules */
function evaluateUpdate(update, rules) {
  const { inputs } = rules;
  const name = String(update?.dependencyName ?? "");
  const ecosystem = update?.packageEcosystem;
  /** @type {string} */
  const canonicalEco = normalizePolicyEcosystem(ecosystem);
  const tiers = isPlainObject(inputs.trustTiers) ? inputs.trustTiers : undefined;
  if (inputs.ecosystems && !inputs.ecosystems.includes(canonicalEco)) {
    return `${name} is a ${ecosystem} update, which the policy's autoMerge.ecosystems leaves out`;
  }
  const candidate = { update, name, ecosystem: canonicalEco };
  return tiers ? evaluateV3Update(candidate, rules, tiers) : evaluateV2Update(candidate, rules);
}

/** @param {DependencyUpdate[]} updates @param {UpdateRules} rules */
function updatesFailure(updates, rules) {
  for (const update of updates) {
    const failure = evaluateUpdate(update, rules);
    if (failure) return failure;
  }
  return "";
}

module.exports = { updatesFailure };
