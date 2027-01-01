import fs from "node:fs";
import path from "node:path";

import { ensureOpenPullRequest, upsertStickyComment } from "#automation-core/code-hosting";
import { renderPrBriefing } from "#automation-core/presentation";
import { readTextRules } from "#automation-core/text-rules";

import { withBoundedRetry } from "./automation-work-queue.mjs";

export function splitTargets(raw) {
  return String(raw || "")
    .split(/[\r\n,]+/u)
    .map((v) => v.trim())
    .filter(Boolean);
}

export function writeJson(file, value) {
  if (!file) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function readFileOrEmpty(file) {
  return file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

export function listFilenames(files) {
  return files
    .map((file) => file?.filename)
    .filter((name) => typeof name === "string" && name !== "");
}

export async function hasOpenLanePullRequest({ github, context, core, branch, privateBrokerless }) {
  if (privateBrokerless) {
    core?.info?.(
      `Skipping open ${branch} PR check on private repository because OIDC broker inputs were omitted (workflow permissions omit pull-requests: read).`,
    );
    return false;
  }
  const openPrs = await withBoundedRetry(() =>
    github.rest.pulls.list({
      ...context.repo,
      state: "open",
      head: `${context.repo.owner}:${branch}`,
      per_page: 1,
    }),
  );
  return openPrs.data.length > 0;
}

export const readBaseBranch = (env) => String(env.BASE_BRANCH || "main").trim() || "main";

const renderEmptyBody = ({ emptySummary }, env) =>
  renderPrBriefing(
    { summaryLines: [emptySummary], verificationLines: [] },
    readTextRules(env.STANDARDS_DIR),
  );

export async function publishLanePullRequest({ github, repo, core, env, prNumber = "", lane }) {
  if (env.HAS_WRITE_TOKEN === "false") {
    core?.info?.(
      `Skipping ${lane.publication} and sticky comment publication because OIDC broker inputs were omitted (workflow permissions are read-only contents: read).`,
    );
    return prNumber;
  }
  const body = readFileOrEmpty(env.PR_BODY_FILE);
  const sticky = readFileOrEmpty(env.STICKY_COMMENT_FILE);
  const head = String(env.TARGET_BRANCH || lane.branch).trim();
  let published = prNumber;
  if (!published && env.PUSHED === "true" && head) {
    const pr = await ensureOpenPullRequest({
      github,
      repo,
      head,
      base: readBaseBranch(env),
      title: lane.title,
      body: body || renderEmptyBody(lane, env),
      retry: withBoundedRetry,
    });
    published = String(pr.number);
  }
  if (published && sticky) {
    await upsertStickyComment({
      github,
      repo,
      issueNumber: Number(published),
      body: sticky,
      markers: [lane.marker],
    });
  }
  return published;
}
