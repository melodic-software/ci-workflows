import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  buildInvestigationFailureComment,
  buildInvestigationRunUrl,
  compensateInvestigationTracker,
  INVESTIGATION_FAILURE_MARKER,
} from "./automation-investigation-failure.mjs";
import {
  readCommentText,
  readIssueText,
  selectReporterContextComments,
} from "./automation-work-comments.mjs";
import { fetchIssueComments } from "./automation-work-ops.mjs";

export {
  buildInvestigationFailureComment,
  compensateInvestigationTracker,
  INVESTIGATION_FAILURE_MARKER,
};

const MAX_COMMENTS = 30;
const MAX_COMMENT_BODY_CHARS = 4000;
const TRUNCATION_SUFFIX = "\n[text after this point removed]";
const INVESTIGATION_SUMMARY_MARKERS = [
  "<!-- automation-investigation-summary -->",
];
const TRUSTED_BOTS = new Set(["github-actions", "melodic-automation-lanes"]);

export function truncateCommentBody(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (text.length <= MAX_COMMENT_BODY_CHARS) return text;
  let cut = MAX_COMMENT_BODY_CHARS - TRUNCATION_SUFFIX.length;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}${TRUNCATION_SUFFIX}`;
}

export async function stageInvestigationContext({
  github,
  context,
  core,
  env = process.env,
}) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const issue = (
    await github.rest.issues.get({
      ...context.repo,
      issue_number: issueNumber,
      mediaType: { format: "full" },
    })
  ).data;
  const corePkg = await import("#automation-core");
  const rawComments = await fetchIssueComments(
    github,
    context.repo,
    issueNumber,
  );
  const comments = selectReporterContextComments(rawComments, issue.user)
    .slice(-MAX_COMMENTS)
    .map((c) => {
      const author = c.author ?? c.user;
      return {
        id: c.databaseId ?? c.id ?? null,
        author: author.login,
        author_type: author.__typename ?? author.type,
        created_at: c.createdAt ?? c.created_at ?? "",
        body: truncateCommentBody(readCommentText(corePkg, c)),
      };
    });
  const payload = {
    kind: "investigation",
    issue_number: issueNumber,
    command_label: env.COMMAND_LABEL,
    investigation_branch: env.INVESTIGATION_BRANCH,
    ...readIssueText(corePkg, issue, core),
    labels: (issue.labels || [])
      .map((l) => (typeof l === "string" ? l : l.name || ""))
      .filter(Boolean),
    comments,
    comments_not_shown: rawComments.length - comments.length,
  };
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, "context.json"),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
  core.setOutput(
    "artifact-name",
    `automation-investigation-context-${issueNumber}-${env.RUN_ATTEMPT}`,
  );
}

export function stageInvestigationFiles({ core, env = process.env }) {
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

export async function postInvestigationComment({
  github,
  context,
  env = process.env,
}) {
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
      INVESTIGATION_SUMMARY_MARKERS.some((marker) => c.body.includes(marker))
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

export async function emitInvestigationEvents({
  github,
  context,
  core,
  env = process.env,
}) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  const rawEvents = (env.EVENTS || "").split(",").filter(Boolean);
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
  const investigationFailedEmpty =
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
      investigationFailedEmpty &&
      typeof github?.rest?.issues?.createComment === "function"
    ) {
      const failureBody = buildInvestigationFailureComment({
        commandLabel: env.COMMAND_LABEL,
        runExplore,
        runResearch,
        exploreFailureClass,
        researchFailureClass,
        exploreOutcome,
        researchOutcome,
        runUrl: buildInvestigationRunUrl(context),
      });
      try {
        await github.rest.issues.createComment({
          ...context.repo,
          issue_number: issueNumber,
          body: failureBody,
        });
      } catch (commentError) {
        core?.warning?.(
          `Could not post investigation failure comment on issue #${issueNumber}: ${commentError?.message || commentError}`,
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
          investigationBranch: env.INVESTIGATION_BRANCH || "",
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
  if (env.SUMMARY_PAYLOAD) {
    fs.writeFileSync(
      env.SUMMARY_PAYLOAD,
      JSON.stringify({
        stageId: `commit-investigation (#${issueNumber})`,
        status: investigationFailedEmpty ? "fail" : "pass",
        summary: investigationFailedEmpty
          ? `Investigation command '${env.COMMAND_LABEL}' failed without output (${exploreFailureClass || researchFailureClass || "no events"})`
          : `Investigation command '${env.COMMAND_LABEL}' completed (${emittedEvents.join(", ") || "no events"})`,
        metrics: {
          branch: env.INVESTIGATION_BRANCH || "none",
          command: env.COMMAND_LABEL || "none",
          eventsEmitted: emittedEvents.join(", ") || "none",
          verifyExistingFixPivot: env.PIVOT === "true",
          pruned: env.PRUNED === "true",
        },
      }),
      "utf8",
    );
  }
}

export async function pruneInvestigationBranch({
  github,
  context,
  core,
  env = process.env,
}) {
  let pruned = "false";
  try {
    await github.rest.git.deleteRef({
      ...context.repo,
      ref: `heads/${env.INVESTIGATION_BRANCH}`,
    });
    pruned = "true";
  } catch (error) {
    if (error.status !== 422 && error.status !== 404) throw error;
  }
  core.setOutput("pruned", pruned);
  return { pruned };
}

export async function checkOpenDependabotPrs({ github, context, core }) {
  const DEPENDABOT_ID = 49699333;
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...context.repo,
    state: "open",
    per_page: 100,
  });
  const hasOpen = pulls.some((pr) => pr?.user?.id === DEPENDABOT_ID);
  core.setOutput("has-open-dependabot-prs", String(hasOpen));
  return { hasOpen };
}
