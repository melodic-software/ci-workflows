"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { TRUSTED_AUTOMATION_BOT_LOGINS } = require("#automation-core/code-hosting");

const {
  PACKAGE_ECOSYSTEMS,
  TRUST_TIER_ORDER,
  WEB_FLOW_ID,
  breaksBelowOne,
  calculateUpdateType,
  classifyUpdateKind,
  findMetadataMismatch,
  globToRegExp,
  isVerifiedDependabotCommit,
  matchesReviewOnlyEntry,
  normalizePolicyEcosystem,
  normalizeRepoPath,
  parseDependabotCommitMetadata,
  resolveDependencyTier,
  validateTrustTiers,
} = require("../../scripts/standards-engines/dependabot-policy/dependabot-policy-core.mjs");

const { DEPENDABOT_ID, DEPENDABOT_REVIEW_TITLE, REVIEW_WORKFLOW_FILE } = require("./constants.cjs");

const UPDATE_TYPES = new Set(["version-update:semver-patch", "version-update:semver-minor"]);
const LANE_AUTHOR = "github-actions[bot]";
const DEFAULT_VERDICT_AUTHORS = new Set([LANE_AUTHOR, ...TRUSTED_AUTOMATION_BOT_LOGINS]);
const AUTOMATION_VERDICT_MARKER = "<!-- automation-review-pull-request -->";
const AUTOMATION_VERDICT_META_RE = /^<!-- automation-review-pull-request:v1 ([^\n]+) -->$/u;
const PRE_AI_PROVENANCES = new Set(["automation-off-deterministic", "degraded-deterministic"]);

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

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const STANDARDS_POLICY_PATH = "components/dependabot-policy/policy.json";
const AUTOMATION_CONFIG_PATH = "automation.json";
const TRUSTED_ACTORS_PATH = "components/trusted-actors/trusted-actors.json";
const SOURCE_CONTROL_PATH = "docs/conventions/source-control.yaml";
const DOWNLOAD_STANDARDS = path.join(__dirname, "..", "download-standards");

function hasAutomationStandardsRepository(text) {
  const parsed = parseJson(text);
  return isObject(parsed) && parsed.conventions?.standardsRepository !== undefined;
}

function standardsNamed(sourceControl) {
  try {
    execFileSync("bash", [path.join(DOWNLOAD_STANDARDS, "named.sh")], {
      input: sourceControl,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return {};
  } catch (error) {
    return {
      failure: `${String(error.stderr ?? "").trim() || error.message}, so no dependabot policy is read`,
    };
  }
}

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
      failure: `the standards ${STANDARDS_POLICY_PATH} could not be read: ${error.message}`,
    };
  }
}

const DEFAULT_PUBLISHER_ALLOWLIST = ["actions/*", "github/*", "anthropics/*"];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isGlobList = (value) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0);
const isStringList = (value) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

function isEmptyOrLegacyDefaultAllowlist(raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed === "") return true;
  const parsed = parseJson(trimmed);
  return JSON.stringify(parsed) === JSON.stringify(DEFAULT_PUBLISHER_ALLOWLIST);
}

function scopePolicyReviewOnly(policyReviewOnly, repository) {
  return policyReviewOnly.filter(
    (entry) => entry.repository.toLowerCase() === repository.toLowerCase(),
  );
}

function isValidReviewOnlyEntry(entry) {
  return (
    isObject(entry) &&
    typeof entry.repository === "string" &&
    typeof entry.dependency === "string" &&
    (entry.ecosystem === undefined || typeof entry.ecosystem === "string") &&
    (entry.directory === undefined || typeof entry.directory === "string")
  );
}

function resolvePolicyInputs(inputs, policyText, repository) {
  const policy = parseJson(policyText);
  const autoMerge = policy?.autoMerge;
  const ecosystems = autoMerge?.ecosystems;
  const policyReviewOnly = autoMerge?.reviewOnly ?? [];
  const validReviewOnly =
    Array.isArray(policyReviewOnly) && policyReviewOnly.every(isValidReviewOnlyEntry);

  if (isObject(policy?.trustTiers)) {
    if (!validateTrustTiers(policy.trustTiers) || !isGlobList(ecosystems) || !validReviewOnly) {
      return {
        failure: `the standards ${STANDARDS_POLICY_PATH} is not a readable dependabot policy (trustTiers, autoMerge.ecosystems, reviewOnly)`,
      };
    }
    const trustTiers = policy.trustTiers;
    const actionGlobs = TRUST_TIER_ORDER.flatMap(
      (tierName) => trustTiers[tierName].ecosystems["github-actions"] ?? [],
    );
    const ownGlobs = Object.values(trustTiers.own.ecosystems).flat();
    const usePolicySsot = isEmptyOrLegacyDefaultAllowlist(inputs.publisherAllowlist);
    const resolved = {
      ...inputs,
      policyVersion: 3,
      repository,
      trustTiers,
      ecosystems: ecosystems.map((name) => normalizePolicyEcosystem(name)),
      ownGlobs,
      policyReviewOnly: scopePolicyReviewOnly(policyReviewOnly, repository),
      publisherAllowlistOverride: !usePolicySsot,
      publisherAllowlist: usePolicySsot
        ? JSON.stringify([...new Set(actionGlobs)])
        : inputs.publisherAllowlist,
    };
    return { inputs: resolved };
  }

  const publishers = autoMerge?.publishers;
  const fastTrack = policy?.fastTrack ?? {};
  const tracks = [fastTrack["github-actions"] ?? [], fastTrack.own ?? []];
  if (
    !isObject(publishers) ||
    !isGlobList(ecosystems) ||
    !validReviewOnly ||
    !isObject(fastTrack) ||
    !tracks.every(isGlobList)
  ) {
    return {
      failure: `the standards ${STANDARDS_POLICY_PATH} is not a readable dependabot policy (autoMerge.publishers, ecosystems, reviewOnly, fastTrack)`,
    };
  }
  const resolved = {
    ...inputs,
    policyVersion: 2,
    repository,
    ecosystems: ecosystems.map((name) => normalizePolicyEcosystem(name)),
    ownGlobs: tracks[1],
    policyReviewOnly: scopePolicyReviewOnly(policyReviewOnly, repository),
  };
  if (isEmptyOrLegacyDefaultAllowlist(inputs.publisherAllowlist)) {
    const auto = Object.keys(publishers).filter(
      (publisher) => publishers[publisher]?.tier === "auto",
    );
    resolved.publisherAllowlist = JSON.stringify([...new Set([...auto, ...tracks.flat()])]);
  }
  return { inputs: resolved };
}

function parseAutomationVerdictMeta(headSha, body) {
  const lines = String(body ?? "").split(/\r?\n/u);
  if (lines.length < 2 || lines[0] !== AUTOMATION_VERDICT_MARKER) return null;
  const match = AUTOMATION_VERDICT_META_RE.exec(lines[1]);
  if (!match) return null;
  const meta = {};
  for (const token of match[1].split(/\s+/u)) {
    const eq = token.indexOf("=");
    if (eq > 0) meta[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return meta.sha === headSha ? meta : null;
}

function isCleanVerdictMeta(meta) {
  if (meta?.outcome !== "pass") return false;
  for (const prefix of ["code", "security"]) {
    if (
      meta[prefix] !== "pass" ||
      meta[`${prefix}_findings`] !== "0" ||
      PRE_AI_PROVENANCES.has(meta[`${prefix}_provenance`] ?? "none")
    ) {
      return false;
    }
  }
  return true;
}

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

function parseVerdictAuthorsInput(configured) {
  if (configured === undefined || configured === null) {
    return { authors: DEFAULT_VERDICT_AUTHORS };
  }
  let list;
  if (configured instanceof Set || Array.isArray(configured)) {
    list = [...configured];
    if (!isStringList(list)) {
      return { failure: "the verdict-authors input must contain only strings" };
    }
  } else if (typeof configured === "string") {
    const parsed = parseVerdictAuthorsString(configured);
    if (parsed.failure) return parsed;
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

function resolveVerdictAuthors(configured) {
  const parsed = parseVerdictAuthorsInput(configured);
  if (parsed.failure) throw new Error(parsed.failure);
  return parsed.authors;
}

function readAiVerdicts(comments, headSha, verdictAuthors) {
  if (!Array.isArray(comments) || !headSha) return [];
  const allowedAuthors = resolveVerdictAuthors(verdictAuthors);
  return comments
    .filter((comment) => allowedAuthors.has(comment?.user?.login))
    .map((comment) => parseAutomationVerdictMeta(headSha, comment.body))
    .filter(Boolean);
}

async function proveDependabotReview(target) {
  const { proveReview } = await import("./prove-review.mjs");
  return proveReview(target);
}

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

function isReviewOnlyUpdate(update, canonicalEco, reviewOnly, inputs) {
  const name = String(update?.dependencyName ?? "");
  if (reviewOnly.includes(name)) return true;
  const policyEntries = Array.isArray(inputs.policyReviewOnly) ? inputs.policyReviewOnly : [];
  const filePaths = Array.isArray(inputs.changedFilePaths) ? inputs.changedFilePaths : [];
  return policyEntries.some((entry) =>
    matchesScopedReviewOnly(entry, {
      repository: inputs.repository ?? entry.repository,
      ecosystem: canonicalEco,
      dependency: name,
      directory: update?.directory,
      filePaths,
    }),
  );
}

function v3EcosystemFailure({ update, name, canonicalEco, inputs, allowlist, packageAutoMerge }) {
  const ecosystem = update?.packageEcosystem;
  if (inputs.ecosystems && !inputs.ecosystems.includes(canonicalEco)) {
    return `${name} is a ${ecosystem} update, which the policy's autoMerge.ecosystems leaves out`;
  }
  if (canonicalEco === "github-actions") {
    if (allowlist && !allowlist.some((pattern) => pattern.test(name))) {
      return `${name} is not an allowlisted publisher`;
    }
  } else if (!PACKAGE_ECOSYSTEMS.has(canonicalEco)) {
    return `${name} is not a supported auto-merge ecosystem update`;
  } else if (!packageAutoMerge) {
    return `${name} is a package update and this repository turned package auto-merge off`;
  }
  return "";
}

function evaluateV3Update({
  update,
  inputs,
  reviewOnly,
  allowlist,
  packageAutoMerge,
  aiReviewReasons,
}) {
  const name = String(update?.dependencyName ?? "");
  const canonicalEco = normalizePolicyEcosystem(update?.packageEcosystem);
  const ecosystemFailure = v3EcosystemFailure({
    update,
    name,
    canonicalEco,
    inputs,
    allowlist,
    packageAutoMerge,
  });
  if (ecosystemFailure) return ecosystemFailure;

  const tierName = resolveDependencyTier(inputs.trustTiers, canonicalEco, name);
  const tierConfig = inputs.trustTiers[tierName];
  const updateKind = classifyUpdateKind(update);
  if (!updateKind) {
    return `${name} is not a patch, minor, or major semver update`;
  }

  if (isReviewOnlyUpdate(update, canonicalEco, reviewOnly, inputs)) {
    aiReviewReasons.push(`${name} is a review-only dependency`);
    return "";
  }
  if (updateKind === "major") {
    if (tierConfig.majorGate === "ai-review") {
      aiReviewReasons.push(`${name} is a major update`);
      return "";
    }
    if (tierConfig.majorGate === "none") return "";
    return `${name} is a major update requiring human review`;
  }
  if (tierConfig.autoMergeUpdates.includes(updateKind)) {
    return "";
  }
  if (tierConfig.nonMajorGate === "ai-review") {
    aiReviewReasons.push(`${name} is a ${tierName} update`);
    return "";
  }
  return `${name} is a ${tierName} update requiring human review`;
}

function evaluateV2Update({ update, inputs, reviewOnly, allowlist, own, packageAutoMerge }) {
  const name = String(update?.dependencyName ?? "");
  const ecosystem = update?.packageEcosystem;
  const canonicalEco = normalizePolicyEcosystem(ecosystem);
  if (inputs.ecosystems && !inputs.ecosystems.includes(canonicalEco)) {
    return `${name} is a ${ecosystem} update, which the policy's autoMerge.ecosystems leaves out`;
  }
  if (isReviewOnlyUpdate(update, canonicalEco, reviewOnly, inputs)) {
    return `${name} is a review-only dependency`;
  }
  if (canonicalEco === "github-actions") {
    if (!allowlist.some((pattern) => pattern.test(name)))
      return `${name} is not an allowlisted publisher`;
  } else if (!PACKAGE_ECOSYSTEMS.has(canonicalEco)) {
    return `${name} is not a GitHub Actions, npm, pip, uv, NuGet, dotnet-sdk, gomod or Docker update`;
  } else if (!packageAutoMerge) {
    return `${name} is a package update and this repository turned package auto-merge off`;
  }
  if (!UPDATE_TYPES.has(update?.updateType)) return `${name} is not a patch or minor update`;
  if (
    breaksBelowOne(
      update,
      own.some((pattern) => pattern.test(name)),
    )
  ) {
    return `${name} changes its minor version below 1.0`;
  }
  return "";
}

function readAllowlist(inputs) {
  if (isObject(inputs.trustTiers) && !inputs.publisherAllowlistOverride) return { allowlist: null };
  const publishers = parseJson(inputs.publisherAllowlist);
  return isGlobList(publishers)
    ? { allowlist: publishers.map((glob) => globToRegExp(glob, "u")) }
    : { failure: "the publisher-allowlist input is not a JSON array of non-empty globs" };
}

function updatesFailure(updates, rules) {
  const evaluate = isObject(rules.inputs.trustTiers) ? evaluateV3Update : evaluateV2Update;
  for (const update of updates) {
    const failure = evaluate({ update, ...rules });
    if (failure) return failure;
  }
  return "";
}

function commitsFailure(commits, headSha) {
  if (commits.length === 0 || commits.at(-1).sha !== headSha) {
    return "the PR head moved after this event";
  }
  const unverified = commits.find((commit) => !isVerifiedDependabotCommit(commit));
  return unverified ? `commit ${unverified.sha} is not a verified Dependabot commit` : "";
}

async function aiReviewFailure({ reason, headSha, listComments, proveReview, verdictAuthors }) {
  const comments = listComments ? await listComments() : [];
  const unproven = readAiVerdicts(comments, headSha, verdictAuthors).every(isCleanVerdictMeta)
    ? await proveReview()
    : "a verdict comment on this commit is not clean";
  return unproven ? `${reason} and awaits a clean AI review verdict: ${unproven}` : "";
}

function extractChangedFilePaths(files) {
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    if (typeof file === "string") return file.length > 0 ? [file] : [];
    return [file?.filename, file?.previous_filename].filter(
      (entry) => typeof entry === "string" && entry.length > 0,
    );
  });
}

async function resolveChangedFilePaths(inputs, listFiles) {
  if (Array.isArray(inputs.changedFilePaths)) return inputs.changedFilePaths;
  const needsFilePaths =
    typeof listFiles === "function" &&
    Array.isArray(inputs.policyReviewOnly) &&
    inputs.policyReviewOnly.some((entry) => Boolean(entry.directory));
  if (!needsFilePaths) return [];
  return extractChangedFilePaths(await listFiles());
}

async function gateFailure({
  pr,
  updates,
  listCommits,
  listComments,
  listFiles,
  proveReview,
  inputs,
}) {
  if (pr?.user?.id !== DEPENDABOT_ID) return "the PR author is not Dependabot";
  if (!Array.isArray(updates) || updates.length === 0) return "no updated dependencies";
  const reviewOnly = parseJson(inputs.reviewOnly);
  if (!isStringList(reviewOnly)) {
    return "the review-only-dependencies input is not a JSON array of names";
  }
  const { authors: verdictAuthors, failure: verdictAuthorsFailure } = parseVerdictAuthorsInput(
    inputs.verdictAuthors,
  );
  if (verdictAuthorsFailure) return verdictAuthorsFailure;
  const { allowlist, failure: allowlistFailure } = readAllowlist(inputs);
  if (allowlistFailure) return allowlistFailure;
  const changedFilePaths = await resolveChangedFilePaths(inputs, listFiles);
  const effectiveInputs = changedFilePaths.length > 0 ? { ...inputs, changedFilePaths } : inputs;
  const aiReviewReasons = [];
  const contentFailure =
    updatesFailure(updates, {
      inputs: effectiveInputs,
      reviewOnly,
      allowlist,
      own: (inputs.ownGlobs ?? []).map((glob) => globToRegExp(glob, "u")),
      packageAutoMerge: inputs.packageAutoMerge === "true",
      aiReviewReasons,
    }) || metadataMismatch(pr, updates);
  if (contentFailure) return contentFailure;
  const headSha = pr.head?.sha;
  const unverified = commitsFailure(await listCommits(), headSha);
  if (unverified || aiReviewReasons.length === 0) return unverified;
  return aiReviewFailure({
    reason: aiReviewReasons[0],
    headSha,
    listComments,
    proveReview,
    verdictAuthors,
  });
}

const BUILD_METADATA_RE = /\+[0-9A-Za-z.-]+$/u;

function parseCommitMetadata(message, branch) {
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

const ARM = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const DISARM = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId }
}`;

async function readBasePolicy({ github, context, pr, env, readStandards }) {
  let automationConfig = "";
  try {
    const { data } = await github.rest.repos.getContent({
      ...context.repo,
      path: AUTOMATION_CONFIG_PATH,
      ref: pr.base.sha,
      mediaType: { format: "raw" },
    });
    automationConfig = String(data);
  } catch (error) {
    if (error.status !== 404) {
      return {
        failure: `${AUTOMATION_CONFIG_PATH} could not be read at the base: ${error.message}`,
      };
    }
  }
  if (hasAutomationStandardsRepository(automationConfig)) {
    const named = standardsNamed(automationConfig);
    return named.failure ? named : readStandards(env);
  }
  let sourceControl = "";
  try {
    const { data } = await github.rest.repos.getContent({
      ...context.repo,
      path: SOURCE_CONTROL_PATH,
      ref: pr.base.sha,
      mediaType: { format: "raw" },
    });
    sourceControl = String(data);
  } catch (error) {
    if (error.status !== 404) {
      return {
        failure: `${SOURCE_CONTROL_PATH} could not be read at the base: ${error.message}`,
      };
    }
  }
  const named = standardsNamed(sourceControl);
  return named.failure ? named : readStandards(env);
}

async function applyGateOutcome({ github, context, core, pr, reason }) {
  if (reason) {
    core.notice(`Auto-merge not armed: ${reason}.`);
    if (pr.auto_merge) {
      await github.graphql(DISARM, { id: pr.node_id });
      core.notice("Disarmed the auto-merge armed on an earlier head.");
    }
    return;
  }
  try {
    await github.graphql(ARM, { id: pr.node_id, head: pr.head.sha });
  } catch (error) {
    if (/is in clean status/iu.test(error.message)) {
      await github.rest.pulls.merge({
        ...context.repo,
        pull_number: pr.number,
        merge_method: "squash",
        sha: pr.head.sha,
      });
      core.info(`Squash-merged #${pr.number} at ${pr.head.sha} directly (PR is in clean status).`);
      return;
    }
    if (!/is in unstable status/iu.test(error.message)) throw error;
    core.warning(`Could not arm auto-merge on #${pr.number}: ${error.message}`);
    return;
  }
  core.info(`Armed squash auto-merge on #${pr.number} at ${pr.head.sha}.`);
}

function listPrComments({ github, context, pullNumber }) {
  if (!github?.rest?.issues?.listComments) return async () => [];
  return () =>
    github.paginate(github.rest.issues.listComments, {
      ...context.repo,
      issue_number: pullNumber,
      per_page: 100,
    });
}

function listPrCommits({ github, context, pullNumber }) {
  return github.paginate(github.rest.pulls.listCommits, {
    ...context.repo,
    pull_number: pullNumber,
    per_page: 100,
  });
}

async function listPrChangedFilePaths({ github, context, pullNumber }) {
  if (!github?.rest?.pulls?.listFiles) return [];
  const files = await github.paginate(github.rest.pulls.listFiles, {
    ...context.repo,
    pull_number: pullNumber,
    per_page: 100,
  });
  return extractChangedFilePaths(files);
}

const callerInputs = (env) => ({
  publisherAllowlist: env.PUBLISHER_ALLOWLIST,
  packageAutoMerge: env.PACKAGE_AUTO_MERGE,
  reviewOnly: env.REVIEW_ONLY_DEPENDENCIES,
});

async function gateAtBase({ github, context, pr, env, readStandards, updates, listCommits }) {
  const policy = await readBasePolicy({
    github,
    context,
    pr,
    env,
    readStandards,
  });
  if (policy.failure) return policy.failure;
  const resolved = resolvePolicyInputs(
    callerInputs(env),
    policy.text,
    `${context.repo.owner}/${context.repo.repo}`,
  );
  if (resolved.failure) return resolved.failure;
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

// An armed skip is disarmed: only a push by someone without write access turns auto-merge off:
// https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request#about-auto-merge
async function runEvent({ github, context, core, env, readStandards = readStandardsPolicy }) {
  const pr = context.payload.pull_request;
  async function eventFailure() {
    if (pr.user?.id !== DEPENDABOT_ID) return "the PR author is not Dependabot";
    if (env.SENDER_ID !== String(DEPENDABOT_ID)) return "this event was not sent by Dependabot";
    if (env.METADATA_OUTCOME !== "success") return "fetching the Dependabot metadata failed";
    const updates = parseJson(env.UPDATED_DEPENDENCIES_JSON || "");
    if (updates === undefined) return "the Dependabot metadata is not valid JSON";
    return gateAtBase({
      github,
      context,
      pr,
      env,
      readStandards,
      updates,
      listCommits: () => listPrCommits({ github, context, pullNumber: pr.number }),
    });
  }

  const reason = await eventFailure();
  await applyGateOutcome({ github, context, core, pr, reason });
}

async function resolveTargetPullRequest({ github, context, env }) {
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
  if (workflowRun) {
    if (workflowRun.conclusion !== "success") return null;
    const listedPr = workflowRun.pull_requests?.[0]?.number;
    if (Number.isInteger(listedPr)) {
      return getPull(listedPr);
    }
    const pulls = await github.paginate(github.rest.pulls.list, {
      ...context.repo,
      state: "open",
      per_page: 100,
    });
    const reviewedSha = String(workflowRun.display_title ?? "").replace(
      DEPENDABOT_REVIEW_TITLE,
      "",
    );
    return (
      pulls.find(
        (candidate) =>
          candidate.user?.id === DEPENDABOT_ID &&
          ([workflowRun.head_sha, reviewedSha].includes(candidate.head?.sha) ||
            candidate.head?.ref === workflowRun.head_branch),
      ) ?? null
    );
  }
  return null;
}

async function runReviewEvent({ github, context, core, env, readStandards = readStandardsPolicy }) {
  const pr = await resolveTargetPullRequest({ github, context, env });
  if (pr?.state !== "open" || pr.user?.id !== DEPENDABOT_ID) {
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
      ? "its head commit carries no readable Dependabot metadata"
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
  DEFAULT_PUBLISHER_ALLOWLIST,
  DEPENDABOT_ID,
  DEPENDABOT_REVIEW_TITLE,
  PRE_AI_PROVENANCES,
  REVIEW_WORKFLOW_FILE,
  PACKAGE_ECOSYSTEMS,
  AUTOMATION_CONFIG_PATH,
  SOURCE_CONTROL_PATH,
  hasAutomationStandardsRepository,
  STANDARDS_POLICY_PATH,
  TRUSTED_ACTORS_PATH,
  WEB_FLOW_ID,
  callerInputs,
  classifyUpdateKind,
  gateFailure,
  listPrChangedFilePaths,
  listPrComments,
  listPrCommits,
  normalizePolicyEcosystem,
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
