import fs from "node:fs";

import { isTrustedAutomationBotComment, listIssueComments } from "#automation-core/code-hosting";

const ISSUE_EVENTS_PER_PAGE = 100;
const MAX_ISSUE_EVENT_PAGES = 10;

export function findLabel(pr, labelName) {
  if (!Array.isArray(pr?.labels)) return null;
  for (const label of pr.labels) {
    const name = typeof label === "string" ? label : label?.name;
    if (typeof name === "string" && name.trim().toLowerCase() === labelName) {
      return name;
    }
  }
  return null;
}

function isHttp404(error) {
  return error?.status === 404 || error?.response?.status === 404;
}

async function listIssueEvents({ github, repo, issueNumber }) {
  if (typeof github?.rest?.issues?.listEvents !== "function") {
    return null;
  }
  if (typeof github.paginate === "function") {
    const paged = await github.paginate(github.rest.issues.listEvents, {
      ...repo,
      issue_number: issueNumber,
      per_page: ISSUE_EVENTS_PER_PAGE,
    });
    return Array.isArray(paged) ? paged : null;
  }
  const collected = [];
  for (let page = 1; page <= MAX_ISSUE_EVENT_PAGES; page += 1) {
    const res = await github.rest.issues.listEvents({
      ...repo,
      issue_number: issueNumber,
      per_page: ISSUE_EVENTS_PER_PAGE,
      page,
    });
    const batch = Array.isArray(res?.data) ? res.data : [];
    collected.push(...batch);
    if (batch.length < ISSUE_EVENTS_PER_PAGE) return collected;
  }
  return null;
}

function findLatestLabelEvent(events, labelName) {
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (
      ev?.event === "labeled" &&
      String(ev?.label?.name || "")
        .trim()
        .toLowerCase() === labelName
    ) {
      return ev;
    }
  }
  return null;
}

export async function findLatestAutomationLabelEvent({ github, repo, core, prNum, labelName }) {
  let events;
  try {
    events = await listIssueEvents({ github, repo, issueNumber: prNum });
  } catch (err) {
    core.warning?.(
      `Could not read issue events for #${prNum} to see who added the '${labelName}' label: ${err?.message || String(err)}`,
    );
    return null;
  }
  const latestEvent = findLatestLabelEvent(events, labelName);
  return latestEvent?.actor && isTrustedAutomationBotComment({ user: latestEvent.actor })
    ? latestEvent
    : null;
}

async function loadCommentsForLabelCheck({ github, repo, prNum, env, loadedComments }) {
  if (Array.isArray(loadedComments)) return loadedComments;
  if (env.COMMENTS_FILE && fs.existsSync(env.COMMENTS_FILE)) {
    return JSON.parse(fs.readFileSync(env.COMMENTS_FILE, "utf8"));
  }
  if (
    typeof github?.paginate !== "function" &&
    typeof github?.rest?.issues?.listComments !== "function"
  ) {
    return null;
  }
  return listIssueComments({ github, repo, issueNumber: prNum });
}

export async function resolveCommentsForLabelCheck({
  github,
  repo,
  core,
  prNum,
  env,
  loadedComments,
  labelName,
}) {
  try {
    return await loadCommentsForLabelCheck({
      github,
      repo,
      prNum,
      env,
      loadedComments,
    });
  } catch (err) {
    core.warning?.(
      `Could not read comments for #${prNum} before checking stale '${labelName}' label: ${err?.message || String(err)}`,
    );
    return null;
  }
}

export async function removeLabelBestEffort({ github, repo, core, prNum, labelName, shortSha }) {
  if (typeof github?.rest?.issues?.removeLabel !== "function") return;
  try {
    await github.rest.issues.removeLabel({
      ...repo,
      issue_number: prNum,
      name: labelName,
    });
    core.info?.(
      `Cleared stale '${labelName}' label on #${prNum} after passing review on ${shortSha}.`,
    );
  } catch (err) {
    if (isHttp404(err)) return;
    core.warning?.(
      `Could not clear stale '${labelName}' label on #${prNum}: ${err?.message || String(err)}`,
    );
  }
}

export async function resolveLivePrForLabelCheck({ github, repo, core, prNum, livePr }) {
  if (livePr || typeof github?.rest?.pulls?.get !== "function") {
    return livePr;
  }
  try {
    return (
      await github.rest.pulls.get({
        ...repo,
        pull_number: prNum,
      })
    )?.data;
  } catch (err) {
    core.warning?.(
      `Could not read PR #${prNum} before checking its stale hold labels: ${err?.message || String(err)}`,
    );
    return null;
  }
}
