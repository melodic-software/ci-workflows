"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const DEPENDABOT_ID = 49699333;
const WEB_FLOW_ID = 19864447;
const ACTIONS_ECOSYSTEM = "github_actions";
const PACKAGE_ECOSYSTEMS = new Set(["npm_and_yarn", "pip", "uv", "nuget"]);
const UPDATE_TYPES = new Set([
  "version-update:semver-patch",
  "version-update:semver-minor",
]);

const globToRegExp = (glob) =>
  new RegExp(
    `^${glob
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join(".*")}$`,
    "u",
  );

const majorMinor = (version) => /^v?(\d+)\.(\d+)/u.exec(String(version ?? ""));
function breaksBelowOne(update, own) {
  const previous = majorMinor(update?.prevVersion);
  if (previous?.[1] !== "0") return false;
  const next = majorMinor(update?.newVersion);
  return next === null || next[1] !== "0" || (!own && next[2] !== previous[2]);
}

function metadataMismatch(pr, updates) {
  const body = String(pr.body ?? "");
  const claims = [
    /\bbump (\S+) from (\S+) to (\S+)/iu.exec(String(pr.title ?? "")),
    ...body.matchAll(/^Updates `([^`]+)` from (\S+) to (\S+)\s*$/gmu),
    ...body.matchAll(
      /^\| \[([^\]]+)\]\([^)]*\) \| `([^`]+)` \| `([^`]+)` \|\s*$/gmu,
    ),
  ].filter(Boolean);
  const claimed = new Set(claims.map((m) => `${m[1]} from ${m[2]} to ${m[3]}`));
  const actual = new Set();
  for (const update of updates) {
    if (!update?.prevVersion || !update?.newVersion) {
      return `${update?.dependencyName} has no from or to version in the metadata`;
    }
    actual.add(
      `${update.dependencyName} from ${update.prevVersion} to ${update.newVersion}`,
    );
  }
  for (const entry of actual) {
    if (!claimed.has(entry))
      return `the title, table and Updates lines do not name ${entry}`;
  }
  for (const entry of claimed) {
    if (!actual.has(entry))
      return `the metadata does not include ${entry}, which the title, a table row or an Updates line names`;
  }
  return "";
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const STANDARDS_POLICY_PATH = "components/dependabot-policy/policy.json";
const SOURCE_CONTROL_PATH = "docs/conventions/source-control.yaml";
const DOWNLOAD_STANDARDS = path.join(__dirname, "..", "download-standards");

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
    const checkout = execFileSync(
      "bash",
      [path.join(DOWNLOAD_STANDARDS, "checkout.sh")],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    ).trim();
    return {
      text: fs.readFileSync(path.join(checkout, STANDARDS_POLICY_PATH), "utf8"),
    };
  } catch (error) {
    return {
      failure: `the standards ${STANDARDS_POLICY_PATH} could not be read: ${error.message}`,
    };
  }
}
const DEFAULT_PUBLISHER_ALLOWLIST = ["actions/*", "github/*", "anthropics/*"];

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isGlobList = (value) =>
  Array.isArray(value) &&
  value.every((entry) => typeof entry === "string" && entry.length > 0);

const METADATA_ECOSYSTEM = {
  "github-actions": ACTIONS_ECOSYSTEM,
  npm: "npm_and_yarn",
  pip: "pip",
  uv: "uv",
  nuget: "nuget",
};

function resolvePolicyInputs(inputs, policyText, repository) {
  const policy = parseJson(policyText);
  const autoMerge = policy?.autoMerge;
  const publishers = autoMerge?.publishers;
  const ecosystems = autoMerge?.ecosystems;
  const policyReviewOnly = autoMerge?.reviewOnly ?? [];
  const fastTrack = policy?.fastTrack ?? {};
  const tracks = [fastTrack["github-actions"] ?? [], fastTrack.own ?? []];
  if (
    !isObject(publishers) ||
    !isGlobList(ecosystems) ||
    !Array.isArray(policyReviewOnly) ||
    !policyReviewOnly.every(
      (entry) =>
        isObject(entry) &&
        typeof entry.repository === "string" &&
        typeof entry.dependency === "string",
    ) ||
    !isObject(fastTrack) ||
    !tracks.every(isGlobList)
  ) {
    return {
      failure: `the standards ${STANDARDS_POLICY_PATH} is not a readable dependabot policy (autoMerge.publishers, ecosystems, reviewOnly, fastTrack)`,
    };
  }
  const resolved = {
    ...inputs,
    ecosystems: ecosystems.map((name) => METADATA_ECOSYSTEM[name] ?? name),
    ownGlobs: tracks[1],
  };
  const callerReviewOnly = parseJson(inputs.reviewOnly);
  if (Array.isArray(callerReviewOnly)) {
    const scoped = policyReviewOnly
      .filter(
        (entry) => entry.repository.toLowerCase() === repository.toLowerCase(),
      )
      .map((entry) => entry.dependency);
    resolved.reviewOnly = JSON.stringify([
      ...new Set([...callerReviewOnly, ...scoped]),
    ]);
  }
  const input = parseJson(inputs.publisherAllowlist);
  if (JSON.stringify(input) === JSON.stringify(DEFAULT_PUBLISHER_ALLOWLIST)) {
    const auto = Object.keys(publishers).filter(
      (publisher) => publishers[publisher]?.tier === "auto",
    );
    resolved.publisherAllowlist = JSON.stringify([
      ...new Set([...auto, ...tracks.flat()]),
    ]);
  }
  return { inputs: resolved };
}

async function gateFailure({ pr, updates, listCommits, inputs }) {
  if (pr?.user?.id !== DEPENDABOT_ID) return "the PR author is not Dependabot";
  if (!Array.isArray(updates) || updates.length === 0)
    return "no updated dependencies";
  const reviewOnly = parseJson(inputs.reviewOnly);
  if (
    !Array.isArray(reviewOnly) ||
    !reviewOnly.every((entry) => typeof entry === "string")
  ) {
    return "the review-only-dependencies input is not a JSON array of names";
  }
  const publishers = parseJson(inputs.publisherAllowlist);
  if (!isGlobList(publishers)) {
    return "the publisher-allowlist input is not a JSON array of non-empty globs";
  }
  const allowlist = publishers.map(globToRegExp);
  const own = (inputs.ownGlobs ?? []).map(globToRegExp);
  const packageAutoMerge = inputs.packageAutoMerge === "true";
  for (const update of updates) {
    const name = String(update?.dependencyName ?? "");
    const ecosystem = update?.packageEcosystem;
    if (inputs.ecosystems && !inputs.ecosystems.includes(ecosystem))
      return `${name} is a ${ecosystem} update, which the policy's autoMerge.ecosystems leaves out`;
    if (reviewOnly.includes(name)) return `${name} is a review-only dependency`;
    if (ecosystem === ACTIONS_ECOSYSTEM) {
      if (!allowlist.some((pattern) => pattern.test(name)))
        return `${name} is not an allowlisted publisher`;
    } else if (!PACKAGE_ECOSYSTEMS.has(ecosystem)) {
      return `${name} is not a GitHub Actions, npm, pip, uv or NuGet update`;
    } else if (!packageAutoMerge) {
      return `${name} is a package update and this repository turned package auto-merge off`;
    }
    if (!UPDATE_TYPES.has(update?.updateType))
      return `${name} is not a patch or minor update`;
    if (
      breaksBelowOne(
        update,
        own.some((pattern) => pattern.test(name)),
      )
    )
      return `${name} changes its minor version below 1.0`;
  }
  const mismatch = metadataMismatch(pr, updates);
  if (mismatch) return mismatch;
  const commits = await listCommits();
  if (commits.length === 0 || commits.at(-1).sha !== pr.head?.sha) {
    return "the PR head moved after this event";
  }
  for (const commit of commits) {
    const verification = commit.commit?.verification;
    if (
      commit.author?.id !== DEPENDABOT_ID ||
      commit.committer?.id !== WEB_FLOW_ID ||
      verification?.verified !== true ||
      verification?.reason !== "valid"
    ) {
      return `commit ${commit.sha} is not a verified Dependabot commit`;
    }
  }
  return "";
}

function calculateUpdateType(previous, next) {
  if (!previous || !next || previous === next) return "";
  const from = previous.replace("v", "").split(".");
  const to = next.replace("v", "").split(".");
  if (from[0] !== to[0]) return "version-update:semver-major";
  if (from.length < 2 || to.length < 2 || from[1] !== to[1])
    return "version-update:semver-minor";
  return "version-update:semver-patch";
}

const METADATA_KEYS = new Set([
  "dependency-name",
  "dependency-version",
  "dependency-type",
  "update-type",
  "dependency-group",
]);

function parseCommitMetadata(message, branch) {
  const text = String(message ?? "");
  const ref = String(branch ?? "");
  if (!ref.startsWith("dependabot") || ref.length < 11) return null;
  const ecosystem = ref.split(ref[10])[1];
  const block = /^-{3}\n([\s\S]*?)\n^\.{3}$/mu.exec(text);
  if (!block || !ecosystem) return null;
  const lines = block[1].split("\n");
  if (lines.shift() !== "updated-dependencies:") return null;
  const entries = [];
  for (const line of lines) {
    const field = /^(- | {2})([a-z-]+): (.+)$/u.exec(line);
    if (!field || !METADATA_KEYS.has(field[2])) return null;
    if (field[1] === "- ") entries.push({});
    const entry = entries.at(-1);
    if (!entry || field[2] in entry) return null;
    entry[field[2]] = field[3].trim().replace(/^(['"])(.*)\1$/u, "$2");
  }
  if (entries.length === 0) return null;
  const linked = new Map();
  for (const line of text.matchAll(
    /^Updates `(\S+)` (?:from (\S+) )?to (\S+)$/gmu,
  )) {
    linked.set(line[1], [
      ...(linked.get(line[1]) ?? []),
      { prevVersion: line[2] ?? "", newVersion: line[3] },
    ]);
  }
  const bump = /^Bumps .* from (v?\d[^ ]*) to (v?\d[^ ]*)\.$/mu.exec(text);
  const seen = new Map();
  const updates = [];
  for (const [index, entry] of entries.entries()) {
    const name = entry["dependency-name"];
    if (!name) return null;
    const nth = seen.get(name) ?? 0;
    seen.set(name, nth + 1);
    const link = linked.get(name)?.[nth];
    const prevVersion =
      link?.prevVersion || (index === 0 ? (bump?.[1] ?? "") : "");
    const newVersion =
      entry["dependency-version"] ||
      link?.newVersion ||
      (index === 0 ? (bump?.[2] ?? "") : "");
    updates.push({
      dependencyName: name,
      updateType:
        entry["update-type"] || calculateUpdateType(prevVersion, newVersion),
      packageEcosystem: ecosystem,
      prevVersion,
      newVersion,
    });
  }
  return updates;
}

const ARM = `mutation($id: ID!, $head: GitObjectID!) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;
const DISARM = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId }
}`;

// An armed skip is disarmed: only a push by someone without write access turns auto-merge off:
// https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/automatically-merging-a-pull-request#about-auto-merge
async function runEvent({
  github,
  context,
  core,
  env,
  readStandards = readStandardsPolicy,
}) {
  const pr = context.payload.pull_request;
  async function eventFailure() {
    if (pr.user?.id !== DEPENDABOT_ID) return "the PR author is not Dependabot";
    if (env.SENDER_ID !== String(DEPENDABOT_ID))
      return "this event was not sent by Dependabot";
    if (env.METADATA_OUTCOME !== "success")
      return "fetching the Dependabot metadata failed";
    const updates = parseJson(env.UPDATED_DEPENDENCIES_JSON || "");
    if (updates === undefined)
      return "the Dependabot metadata is not valid JSON";
    const policy = await readBasePolicy();
    if (policy.failure) return policy.failure;
    const resolved = resolvePolicyInputs(
      {
        publisherAllowlist: env.PUBLISHER_ALLOWLIST,
        packageAutoMerge: env.PACKAGE_AUTO_MERGE,
        reviewOnly: env.REVIEW_ONLY_DEPENDENCIES,
      },
      policy.text,
      `${context.repo.owner}/${context.repo.repo}`,
    );
    if (resolved.failure) return resolved.failure;
    return gateFailure({
      pr,
      updates,
      listCommits: () =>
        github.paginate(github.rest.pulls.listCommits, {
          ...context.repo,
          pull_number: pr.number,
          per_page: 100,
        }),
      inputs: resolved.inputs,
    });
  }

  async function readBasePolicy() {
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

  const reason = await eventFailure();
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
    if (!/is in (clean|unstable) status/iu.test(error.message)) throw error;
    core.warning(`Could not arm auto-merge on #${pr.number}: ${error.message}`);
    return;
  }
  core.info(`Armed squash auto-merge on #${pr.number} at ${pr.head.sha}.`);
}

module.exports = {
  DEFAULT_PUBLISHER_ALLOWLIST,
  DEPENDABOT_ID,
  SOURCE_CONTROL_PATH,
  STANDARDS_POLICY_PATH,
  WEB_FLOW_ID,
  gateFailure,
  parseCommitMetadata,
  readStandardsPolicy,
  standardsNamed,
  resolvePolicyInputs,
  runEvent,
};
