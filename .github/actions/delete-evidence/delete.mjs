import { appendFileSync } from "node:fs";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { createGitHubClientFactory } from "../../scripts/github-api-client/github-client-core.mjs";
import { paginate } from "../../scripts/github-api-client/github-request-core.mjs";
import names from "../publish-evidence/names.json" with { type: "json" };
import * as rateGuard from "../setup-api-budget/rate-guard.mjs";

// Why 7: a daily run then tries each pull request at least 7 times, so failed or missed runs heal
// for up to a week, which is time to see a red run and repair it. What slips past still expires
// after evidence.retentionDays. Each extra day costs one more day of pull requests in every run.
export const LOOKBACK_DAYS = 7;
const DAY_MS = 86_400_000;
const PER_PAGE = 100;

export function artifactNames(number) {
  const name = names.name.replace("{number}", String(number));
  return [name, ...[...new Set(Object.values(names.extensions))].map((s) => `${name}.${s}`)];
}

export function graceDays(settings) {
  const days = JSON.parse(settings).gracePeriodDays;
  if (!Number.isInteger(days) || days < 0 || days > 90)
    throw new Error("evidence.gracePeriodDays is not a whole number from 0 to 90");
  return days;
}

const closedBy = (pull, cutoff) => pull?.state === "closed" && Date.parse(pull.closed_at) <= cutoff;

const rateLimited = (error) => error?.name === "RateLimitStop";

async function closedBetween(github, repo, since, cutoff) {
  const found = new Map();
  for (let page = 1; ; page += 1) {
    const batch = await github(
      "GET",
      `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`,
    );
    for (const pull of batch) {
      if (closedBy(pull, cutoff) && Date.parse(pull.closed_at) >= since)
        found.set(pull.number, pull);
    }
    // Why: a pull request is never updated before it closes, so no later page can hold one.
    if (batch.length < PER_PAGE || Date.parse(batch.at(-1).updated_at) < since) break;
  }
  // Why newest first: when the rate limit ends a run, the newly due ones are already done.
  return [...found.values()].sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at));
}

async function recordingsOf({ github, repo, left }, number) {
  const found = [];
  for (const name of artifactNames(number)) {
    try {
      const listed = await paginate(
        github,
        `/repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}`,
        { key: "artifacts" },
      );
      found.push(...listed.filter((a) => a.name === name && !a.expired));
    } catch (error) {
      if (rateLimited(error)) throw error;
      left.push(`${name}: not listed (${error.message})`);
    }
  }
  return found;
}

async function deletePull(run, number) {
  const { github, repo, cutoff, dryRun, done, left, log } = run;
  const found = await recordingsOf(run, number);
  if (found.length === 0) return;
  const label = (a) => `#${number} ${a.name} (artifact ${a.id})`;
  let current;
  try {
    current = await github("GET", `/repos/${repo}/pulls/${number}`);
  } catch (error) {
    left.push(...found.map((a) => `${label(a)}: pull request not read (${error.message})`));
    if (rateLimited(error)) throw error;
    return;
  }
  if (!closedBy(current, cutoff)) {
    log(`kept: #${number} is open again or closed too recently`);
    return;
  }
  for (const [index, artifact] of found.entries()) {
    try {
      if (!dryRun) await github("DELETE", `/repos/${repo}/actions/artifacts/${artifact.id}`);
    } catch (error) {
      if (rateLimited(error)) {
        left.push(...found.slice(index).map((a) => `${label(a)}: rate limit`));
        throw error;
      }
      if (error.status !== 404) {
        left.push(`${label(artifact)}: not deleted (${error.message})`);
        continue;
      }
    }
    done.push(label(artifact));
    log(`${dryRun ? "would delete" : "deleted"}: ${label(artifact)}`);
  }
}

export async function deleteEvidence({ github, repo, days, dryRun, now, log }) {
  const cutoff = now - days * DAY_MS;
  const pulls = await closedBetween(github, repo, cutoff - LOOKBACK_DAYS * DAY_MS, cutoff);
  const run = { github, repo, cutoff, dryRun, log, done: [], left: [] };
  for (const [index, { number }] of pulls.entries()) {
    try {
      await deletePull(run, number);
    } catch (error) {
      if (!rateLimited(error)) throw error;
      const rest = pulls.slice(index).map((pull) => `#${pull.number}`);
      run.left.push(`${error.message}. Not finished: ${rest.join(" ")}`);
      break;
    }
  }
  return { pulls: pulls.length, done: run.done, left: run.left };
}

export function summary({ pulls, done, left }, dryRun) {
  const list = (items) => items.map((item) => `- ${item}`).join("\n");
  return [
    `## ${dryRun ? "Dry run: would delete" : "Deleted"} ${done.length} recording(s)`,
    `${pulls} pull request(s) due.`,
    list(done),
    ...(left.length === 0 ? [] : [`## Left (${left.length})`, list(left)]),
  ].join("\n\n");
}

export function githubClient({ token, apiUrl, dryRun, pace = () => delay(100), ...options }) {
  const log = (line) => process.stdout.write(`${line}\n`);
  const { createGitHub } = createGitHubClientFactory({
    rateGuard,
    defaultLatch: () => rateGuard.createRateLimitLatch({ hold: true }),
    defaultLog: log,
  });
  const github = createGitHub({ token, apiUrl, ...options });
  return async (method, apiPath) => {
    if (dryRun && method !== "GET") throw new Error(`dry-run refuses ${method} ${apiPath}`);
    await pace();
    return github(method, apiPath);
  };
}

async function main(env = process.env) {
  const repo = env.REPOSITORY;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? ""))
    throw new Error("REPOSITORY is not owner/repo");
  const dryRun = env.DRY_RUN !== "false";
  const result = await deleteEvidence({
    github: githubClient({ token: env.GITHUB_TOKEN, apiUrl: env.GITHUB_API_URL, dryRun }),
    repo,
    days: graceDays(env.SETTINGS),
    dryRun,
    now: Date.now(),
    log: (line) => process.stdout.write(`${line}\n`),
  });
  const text = summary(result, dryRun);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (result.left.length > 0) {
    process.stdout.write(`::error::Left: ${result.left.join("; ")}\n`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    process.stdout.write(`::error::${error.message}\n`);
    process.exitCode = 1;
  });
}
