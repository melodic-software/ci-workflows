import { appendFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { createGitHubClientFactory } from "../../scripts/github-api-client/github-client-core.mjs";
import { paginate } from "../../scripts/github-api-client/github-request-core.mjs";
import { isRetentionOver } from "../../scripts/retention-after-close.mjs";
import * as rateGuard from "../setup-api-budget/rate-guard.mjs";

const EVIDENCE = /^pr-([1-9][0-9]*)-evidence(?:\.(?:webm|mp4|png|jpg))?$/;

export function retentionDaysAfterClose(settings) {
  const days = JSON.parse(settings).retentionDaysAfterClose;
  if (!Number.isInteger(days) || days < 0 || days > 90)
    throw new Error("evidence.retentionDaysAfterClose is not a whole number from 0 to 90");
  return days;
}
async function evidenceByPull(github, repo) {
  const listed = await paginate(github, `/repos/${repo}/actions/artifacts`, {
    key: "artifacts",
    max: Number.POSITIVE_INFINITY,
  });
  const pulls = new Map();
  for (const artifact of new Map(listed.map((a) => [a.id, a])).values()) {
    const number = EVIDENCE.exec(artifact.name)?.[1];
    if (number === undefined || artifact.expired) continue;
    pulls.set(number, [...(pulls.get(number) ?? []), artifact]);
  }
  return pulls;
}

async function deletePull(run, number, artifacts) {
  const { github, repo, days, now, dryRun, done, left, log } = run;
  const label = (a) => `#${number} ${a.name} (artifact ${a.id})`;
  let pull;
  try {
    pull = await github("GET", `/repos/${repo}/pulls/${number}`);
  } catch (error) {
    left.push(...artifacts.map((a) => `${label(a)}: pull request not read (${error.message})`));
    return;
  }
  const closedAt = pull.state === "closed" ? pull.closed_at : null;
  if (!isRetentionOver({ closedAt, retentionDaysAfterClose: days, now })) return;
  for (const artifact of artifacts) {
    try {
      if (!dryRun) await github("DELETE", `/repos/${repo}/actions/artifacts/${artifact.id}`);
    } catch (error) {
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
  const pulls = await evidenceByPull(github, repo);
  const run = { github, repo, days, now, dryRun, log, done: [], left: [] };
  for (const [number, artifacts] of pulls) await deletePull(run, number, artifacts);
  return { pulls: pulls.size, done: run.done, left: run.left };
}

export function summary({ pulls, done, left }, dryRun) {
  const list = (items) => items.map((item) => `- ${item}`).join("\n");
  return [
    `## ${dryRun ? "Dry run: would delete" : "Deleted"} ${done.length} evidence artifact(s)`,
    `${pulls} pull request(s) have evidence.`,
    list(done),
    ...(left.length === 0 ? [] : [`## Left (${left.length})`, list(left)]),
  ].join("\n\n");
}

export function githubClient({ token, apiUrl, dryRun, ...options }) {
  const { createGitHub } = createGitHubClientFactory({ rateGuard });
  const github = createGitHub({ token, apiUrl, ...options });
  return async (method, apiPath) => {
    if (dryRun && method !== "GET") throw new Error(`dry-run refuses ${method} ${apiPath}`);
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
    days: retentionDaysAfterClose(env.SETTINGS),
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
