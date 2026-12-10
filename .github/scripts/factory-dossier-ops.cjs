"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_COMMENTS = 30;
const MAX_COMMENT_BODY_CHARS = 4000;
const TRUNCATION_SUFFIX = "\n...[truncated]";
const DOSSIER_SUMMARY_MARKER = "<!-- factory-dossier-summary -->";
const DOSSIER_FAILURE_MARKER = "<!-- factory-dossier-failure -->";
const TRUSTED_BOTS = new Set(["github-actions", "melodic-automation-lanes"]);

function sanitizeFailureToken(raw) {
  return String(raw || "")
    .replace(/[\r\n]+/gu, " ")
    .replace(/`/gu, "'")
    .replaceAll("\u2014", "-")
    .replace(/<!--|-->/gu, "")
    .replace(/@/gu, "@\u200b")
    .trim()
    .slice(0, 120);
}

function buildDossierRunUrl(context) {
  const serverUrl = String(context?.serverUrl || "").replace(/\/+$/u, "");
  const owner = context?.repo?.owner;
  const repo = context?.repo?.repo;
  const runId = context?.runId;
  if (!serverUrl || !owner || !repo || !runId) return "";
  return `${serverUrl}/${owner}/${repo}/actions/runs/${runId}`;
}

function buildDossierFailureComment({
  commandLabel,
  runExplore,
  runResearch,
  exploreFailureClass,
  researchFailureClass,
  exploreOutcome,
  researchOutcome,
  runUrl,
}) {
  const phases = [];
  if (runExplore) {
    const detail = exploreFailureClass || exploreOutcome || "no output";
    phases.push(`explore (${sanitizeFailureToken(detail)})`);
  }
  if (runResearch) {
    const detail = researchFailureClass || researchOutcome || "no output";
    phases.push(`research (${sanitizeFailureToken(detail)})`);
  }
  if (phases.length === 0) {
    const fallback =
      exploreFailureClass ||
      researchFailureClass ||
      exploreOutcome ||
      researchOutcome ||
      "no output";
    phases.push(`dossier (${sanitizeFailureToken(fallback)})`);
  }
  const hitMaxTurns =
    exploreFailureClass === "max-turns" || researchFailureClass === "max-turns";
  const safeCommand = sanitizeFailureToken(commandLabel || "dossier");
  const lines = [
    DOSSIER_FAILURE_MARKER,
    `### Factory Dossier: Failed (\`${safeCommand}\`)`,
    "",
    hitMaxTurns
      ? `Dossier execution hit \`max-turns\` without producing structured output (${phases.join(", ")}).`
      : `Dossier execution produced no output (${phases.join(", ")}).`,
  ];
  if (runUrl) {
    lines.push("", `- **Run:** ${runUrl}`);
  }
  const rawCommand = String(commandLabel || "").trim();
  const willRemoveLabel =
    Boolean(rawCommand) && rawCommand !== "prune" && rawCommand !== "all";
  if (willRemoveLabel) {
    lines.push(
      "",
      `Removing \`${safeCommand}\` so this run does not stall silently. Re-apply the label or inspect the workflow run logs to retry.`,
    );
  } else {
    lines.push(
      "",
      "Inspect the workflow run logs and re-run the dossier command to retry.",
    );
  }
  return `${lines.join("\n")}\n`;
}

function truncateCommentBody(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (text.length <= MAX_COMMENT_BODY_CHARS) return text;
  let cut = MAX_COMMENT_BODY_CHARS - TRUNCATION_SUFFIX.length;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}${TRUNCATION_SUFFIX}`;
}

async function stageDossierContext({
  github,
  context,
  core,
  env = process.env,
}) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const issue = (
    await github.rest.issues.get({ ...context.repo, issue_number: issueNumber })
  ).data;
  const rawComments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: issueNumber,
    per_page: 100,
  });
  const comments = rawComments.slice(-MAX_COMMENTS).map((c) => ({
    id: typeof c.id === "number" ? c.id : null,
    author: c.user?.login || "",
    author_type: c.user?.type || "User",
    created_at: c.created_at || "",
    body: truncateCommentBody(c.body),
  }));
  const payload = {
    kind: "dossier",
    issue_number: issueNumber,
    command_label: env.COMMAND_LABEL,
    dossier_branch: env.DOSSIER_BRANCH,
    title: issue.title || "",
    body: issue.body || "",
    labels: (issue.labels || [])
      .map((l) => (typeof l === "string" ? l : l.name || ""))
      .filter(Boolean),
    comments,
  };
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, "context.json"),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
  core.setOutput(
    "artifact-name",
    `factory-dossier-context-${issueNumber}-${env.RUN_ATTEMPT}`,
  );
}

function stageDossierFiles({ core, env = process.env }) {
  fs.mkdirSync(env.STAGE_DIR, { recursive: true });
  let pivot = env.PRECHECK_PIVOT === "true";
  const events = [];
  for (const [envKey, targetName, evt] of [
    ["EXPLORE_ART", "explore.md", "explored"],
    ["RESEARCH_ART", "research.md", "researched"],
  ]) {
    const name = env[envKey];
    if (!name) continue;
    const full = path.join(env.ARTIFACT_DIR, name);
    if (!fs.existsSync(full)) continue;
    const payload = JSON.parse(fs.readFileSync(full, "utf8"));
    if (payload.existing_fix_detected === true) pivot = true;
    if (
      typeof payload.markdown === "string" &&
      payload.markdown.trim() !== ""
    ) {
      fs.writeFileSync(
        path.join(env.STAGE_DIR, targetName),
        `${payload.markdown.trim()}\n`,
        "utf8",
      );
      events.push(evt);
    }
  }
  core.setOutput("pivot", String(pivot));
  core.setOutput("events", events.join(","));
}

async function postDossierComment({ github, context, env = process.env }) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  if (!env.COMMENT_OUT || !fs.existsSync(env.COMMENT_OUT)) return;
  const body = fs.readFileSync(env.COMMENT_OUT, "utf8");
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: issueNumber,
    per_page: 100,
  });
  const existing = comments.findLast((c) => {
    const baseLogin = String(c.user?.login || "")
      .replace(/\[bot\]$/iu, "")
      .toLowerCase();
    return (
      c.user?.type === "Bot" &&
      TRUSTED_BOTS.has(baseLogin) &&
      typeof c.body === "string" &&
      c.body.includes(DOSSIER_SUMMARY_MARKER)
    );
  });
  let persisted = false;
  if (existing && Number.isInteger(existing.id) && existing.id > 0) {
    try {
      await github.rest.issues.updateComment({
        ...context.repo,
        comment_id: existing.id,
        body,
      });
      persisted = true;
    } catch (err) {
      if (err?.status !== 404 && err?.response?.status !== 404) throw err;
    }
  }
  if (!persisted) {
    await github.rest.issues.createComment({
      ...context.repo,
      issue_number: issueNumber,
      body,
    });
  }
}

async function emitDossierEvents({ github, context, core, env = process.env }) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const rawEvents = (env.EVENTS || "").split(",").filter(Boolean);
  if (
    env.COMMAND_LABEL === "needs-prototype" &&
    rawEvents.length > 0 &&
    !rawEvents.includes("prototyped")
  ) {
    rawEvents.push("prototyped");
  }
  const exploreFailureClass = String(env.EXPLORE_FAILURE_CLASS || "")
    .trim()
    .toLowerCase();
  const researchFailureClass = String(env.RESEARCH_FAILURE_CLASS || "")
    .trim()
    .toLowerCase();
  const exploreOutcome = String(env.EXPLORE_OUTCOME || "")
    .trim()
    .toLowerCase();
  const researchOutcome = String(env.RESEARCH_OUTCOME || "")
    .trim()
    .toLowerCase();
  const runExplore = env.RUN_EXPLORE === "true";
  const runResearch = env.RUN_RESEARCH === "true";
  const anyLegFailed =
    env.ANY_LEG_FAILED === "true" ||
    exploreOutcome === "failure" ||
    researchOutcome === "failure" ||
    Boolean(exploreFailureClass) ||
    Boolean(researchFailureClass);
  const dossierFailedEmpty =
    rawEvents.length === 0 &&
    env.PRUNED !== "true" &&
    env.COMMAND_LABEL !== "prune" &&
    env.PIVOT !== "true" &&
    (anyLegFailed || runExplore || runResearch);
  const labelsAdded = [];
  const labelsRemoved = [];
  let emittedEvents = [];
  let trackerWriteError = null;
  try {
    const [repoLabels, issueLabels] = await Promise.all([
      github.paginate(github.rest.issues.listLabelsForRepo, {
        ...context.repo,
        per_page: 100,
      }),
      github.paginate(github.rest.issues.listLabelsOnIssue, {
        ...context.repo,
        issue_number: issueNumber,
        per_page: 100,
      }),
    ]);
    const existing = new Set(repoLabels.map((l) => l.name));
    const alreadyOnIssue = new Set(issueLabels.map((l) => l.name));
    emittedEvents = rawEvents.filter((l) => existing.has(l));
    const newlyAdded = emittedEvents.filter((l) => !alreadyOnIssue.has(l));
    if (newlyAdded.length > 0) {
      await github.rest.issues.addLabels({
        ...context.repo,
        issue_number: issueNumber,
        labels: newlyAdded,
      });
      labelsAdded.push(...newlyAdded);
    }
    if (
      dossierFailedEmpty &&
      typeof github?.rest?.issues?.createComment === "function"
    ) {
      const failureBody = buildDossierFailureComment({
        commandLabel: env.COMMAND_LABEL,
        runExplore,
        runResearch,
        exploreFailureClass,
        researchFailureClass,
        exploreOutcome,
        researchOutcome,
        runUrl: buildDossierRunUrl(context),
      });
      try {
        await github.rest.issues.createComment({
          ...context.repo,
          issue_number: issueNumber,
          body: failureBody,
        });
      } catch (commentError) {
        core?.warning?.(
          `Could not post dossier failure comment on issue #${issueNumber}: ${commentError?.message || commentError}`,
        );
      }
    }
    if (
      env.COMMAND_LABEL &&
      env.COMMAND_LABEL !== "prune" &&
      env.COMMAND_LABEL !== "all"
    ) {
      try {
        await github.rest.issues.removeLabel({
          ...context.repo,
          issue_number: issueNumber,
          name: env.COMMAND_LABEL,
        });
        labelsRemoved.push(env.COMMAND_LABEL);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
  } catch (error) {
    trackerWriteError = error instanceof Error ? error.message : String(error);
  }
  if (trackerWriteError) {
    if (env.COMPENSATION_PAYLOAD) {
      fs.writeFileSync(
        env.COMPENSATION_PAYLOAD,
        JSON.stringify({
          issueNumber,
          dossierBranch: env.DOSSIER_BRANCH || "",
          branchPushed: env.BRANCH_PUSHED === "true",
          labelsAdded,
          labelsRemoved,
          trackerWriteError,
        }),
        "utf8",
      );
    }
    core.setOutput("emitted-events", "");
    core.setOutput("compensation-needed", "true");
    return;
  }
  core.setOutput("compensation-needed", "false");
  core.setOutput("emitted-events", emittedEvents.join(","));
  fs.writeFileSync(
    env.SUMMARY_PAYLOAD,
    JSON.stringify({
      stageId: `factory-dossier (#${issueNumber})`,
      status: dossierFailedEmpty ? "fail" : "pass",
      summary: dossierFailedEmpty
        ? `Dossier command '${env.COMMAND_LABEL}' failed without output (${exploreFailureClass || researchFailureClass || "no events"})`
        : `Dossier command '${env.COMMAND_LABEL}' completed (${emittedEvents.join(", ") || "no events"})`,
      metrics: {
        branch: env.DOSSIER_BRANCH || "none",
        command: env.COMMAND_LABEL || "none",
        eventsEmitted: emittedEvents.join(", ") || "none",
        verifyExistingFixPivot: env.PIVOT === "true",
        pruned: env.PRUNED === "true",
      },
    }),
    "utf8",
  );
}

async function compensateDossierTracker({
  github,
  context,
  core,
  env = process.env,
}) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const actions = JSON.parse(env.COMPENSATION_ACTIONS || "[]");
  for (const action of Array.isArray(actions) ? actions : []) {
    if (typeof action !== "string") continue;
    if (action.startsWith("revert-added-labels:")) {
      const names = action
        .slice("revert-added-labels:".length)
        .split(",")
        .filter(Boolean);
      for (const name of names) {
        try {
          await github.rest.issues.removeLabel({
            ...context.repo,
            issue_number: issueNumber,
            name,
          });
        } catch (err) {
          if (err?.status !== 404) {
            core.warning(
              `Compensation failed removing label ${name}: ${err?.message || err}`,
            );
          }
        }
      }
    } else if (action.startsWith("restore-command-labels:")) {
      const labels = action
        .slice("restore-command-labels:".length)
        .split(",")
        .filter(Boolean);
      if (labels.length > 0) {
        await github.rest.issues.addLabels({
          ...context.repo,
          issue_number: issueNumber,
          labels,
        });
      }
    }
  }
  throw new Error(
    env.COMPENSATION_SUMMARY ||
      "Dossier tracker write failed and required compensation.",
  );
}

module.exports = {
  DOSSIER_FAILURE_MARKER,
  buildDossierFailureComment,
  compensateDossierTracker,
  emitDossierEvents,
  postDossierComment,
  stageDossierContext,
  stageDossierFiles,
  truncateCommentBody,
};
