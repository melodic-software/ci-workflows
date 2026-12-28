// @ts-check
import { isPlainObject } from "#automation-core/types";

import { commitPulls, GitHubError, graphQLReader, isFault } from "./github-client.mjs";

export { isPlainObject };

/** @import { ActorIds, GitHub, PullDetails, Rerun, TriggerPull } from "./types.ts" */
/** @import { PullLookup, ReadPull, ResolveRunPull } from "./types.ts" */
/** @import { ReadOrRefuse, ReadRerunner, RequireOnDefaultBranch } from "./types.ts" */

export const PR_NUMBER = /^[1-9][0-9]{0,9}$/;
export const HEAD_REF = /^[A-Za-z0-9._/-]+$/;
export const SHA = /^[0-9a-f]{40}$/;
export const RUN_ID = /^[1-9][0-9]{0,19}$/;
const RUN_ATTEMPT = /^[1-9][0-9]{0,4}$/;
export const REPOSITORY = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
const HEAD_READ_DELAYS_MS = [5000, 10_000, 20_000, 25_000];

/** @param {unknown} value @returns {value is number} */
const integerId = (value) => Number.isInteger(value);

/** @param {TriggerPull[]} pulls @returns {pulls is [TriggerPull]} */
const hasOnePull = (pulls) => pulls.length === 1;

/** @param {string} value */
export const splitTokens = (value) => value.split(/[\s,]+/).filter(Boolean);

export class Stop extends Error {
  /** @param {string} reason */
  constructor(reason, fault = false) {
    super(reason);
    this.reason = reason;
    this.fault = fault;
  }
}

/** @param {string} reason */
export function stopped(reason) {
  return {
    proceed: "false",
    reason,
    "pr-number": "",
    "head-ref": "",
    "head-sha": "",
    "base-sha": "",
    "pr-base-sha": "",
  };
}

/** @param {GitHub} github @param {PullDetails} pull */
async function headRefSha(github, pull) {
  const repository = pull.head?.repo?.full_name ?? "";
  const ref = pull.head?.ref;
  if (!REPOSITORY.test(repository) || typeof ref !== "string" || ref === "") {
    return null;
  }
  const encoded = ref.split("/").map(encodeURIComponent).join("/");
  try {
    const sha = (await github("GET", `/repos/${repository}/git/ref/heads/${encoded}`))?.object?.sha;
    return SHA.test(sha ?? "") ? sha : null;
  } catch (error) {
    if (isPlainObject(error) && error.status === 404) return null;
    throw error;
  }
}

/** @type {ReadPull} */
async function readPull(github, base, prNumber, sleep, confirmable = () => true) {
  for (let read = 0; ; read += 1) {
    const pull = await github("GET", `${base}/pulls/${prNumber}`);
    if (!confirmable(pull)) {
      return { pull, headConfirmed: false };
    }
    const refSha = await headRefSha(github, pull);
    if (refSha !== null && refSha === pull.head?.sha) {
      return { pull, headConfirmed: true };
    }
    if (read === HEAD_READ_DELAYS_MS.length) {
      return { pull, headConfirmed: false };
    }
    await sleep(HEAD_READ_DELAYS_MS[read] ?? 0);
  }
}

/** @type {PullLookup} */
export async function fetchPull(github, repository, number, sleep) {
  /** @param {PullDetails} pull */
  const sameRepo = (pull) => pull.head?.repo?.full_name === repository;
  let read;
  try {
    read = await readPull(github, `/repos/${repository}`, number, sleep, sameRepo);
  } catch (error) {
    throw new Stop("no-pr", isFault(error));
  }
  if (!read.headConfirmed && sameRepo(read.pull)) {
    throw new Stop("head-lag");
  }
  return read.pull;
}

/** @type {ResolveRunPull} */
export async function resolveRunPull(github, repository, run, attemptTimeoutMs) {
  if (!SHA.test(run.head_sha ?? "")) {
    throw new Stop("no-pr");
  }
  /** @type {TriggerPull[]} */
  let pulls;
  try {
    pulls = await commitPulls({
      repository,
      sha: run.head_sha,
      readRest: () =>
        github("GET", `/repos/${repository}/commits/${run.head_sha}/pulls?per_page=100&page=1`),
      readGraphQL: graphQLReader(github),
      timeoutMs: attemptTimeoutMs,
    });
  } catch (error) {
    throw new Stop("no-pr", isFault(error));
  }
  const matches = pulls.filter(
    (pull) =>
      pull.state === "open" &&
      pull.head?.sha === run.head_sha &&
      pull.head?.repo?.full_name === repository,
  );
  if (!hasOnePull(matches)) {
    throw new Stop("no-pr");
  }
  return matches[0];
}

/** @type {ReadOrRefuse} */
export async function readOrRefuse(github, apiPath, reason = "untrusted-actor") {
  let body;
  try {
    body = await github("GET", apiPath);
  } catch (error) {
    throw new Stop(reason, isFault(error));
  }
  if (!isPlainObject(body)) {
    throw new Stop(reason);
  }
  return body;
}

/** @type {ReadRerunner} */
export async function readRerunner(github, repository, runId, runAttempt) {
  const refuse = "untrusted-rerunner";
  if (!RUN_ID.test(runId) || !RUN_ATTEMPT.test(runAttempt)) {
    throw new Stop(refuse);
  }
  const own = await readOrRefuse(github, `/repos/${repository}/actions/runs/${runId}`, refuse);
  if (
    String(own.id) !== runId ||
    own.run_attempt !== Number(runAttempt) ||
    !integerId(own.triggering_actor?.id)
  ) {
    throw new Stop(refuse);
  }
  return own.triggering_actor.id;
}

/** @param {Rerun & { pool: ActorIds }} options */
export async function checkRerunner({ github, repository, runId, runAttempt, pool, deniedIds }) {
  const rerunnerId = await readRerunner(github, repository, runId, runAttempt);
  if (!pool.has(rerunnerId) || deniedIds.has(rerunnerId)) {
    throw new Stop("untrusted-rerunner");
  }
}

/** @type {RequireOnDefaultBranch} */
export async function requireOnDefaultBranch(github, repository, defaultBranch, headSha, reason) {
  let tagAbsent = false;
  let fault = false;
  try {
    await github("GET", `/repos/${repository}/git/ref/tags/${defaultBranch}`);
  } catch (error) {
    tagAbsent = error instanceof GitHubError && error.status === 404;
    fault = isFault(error);
  }
  if (!tagAbsent) {
    throw new Stop(reason, fault);
  }
  const tip = await readOrRefuse(
    github,
    `/repos/${repository}/git/ref/heads/${defaultBranch}`,
    reason,
  );
  if (tip.ref !== `refs/heads/${defaultBranch}` || !SHA.test(tip.object?.sha ?? "")) {
    throw new Stop(reason);
  }
  const comparison = await readOrRefuse(
    github,
    `/repos/${repository}/compare/${headSha}...${tip.object?.sha}`,
    reason,
  );
  if (comparison.status !== "ahead" && comparison.status !== "identical") {
    throw new Stop(reason);
  }
}

/** @param {PullDetails} pull @param {string | undefined} defaultBranch */
export function trustedBaseSha(pull, defaultBranch) {
  if (typeof defaultBranch !== "string" || !HEAD_REF.test(defaultBranch)) {
    return "";
  }
  if (pull.base?.ref === defaultBranch) {
    return pull.base.sha;
  }
  const stackBase = pull.stack?.base;
  return isPlainObject(stackBase) &&
    stackBase.ref === defaultBranch &&
    SHA.test(stackBase.sha ?? "")
    ? stackBase.sha
    : "";
}
