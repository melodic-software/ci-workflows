import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { upsertStickyComment } from "#automation-core/code-hosting";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { buildRunUrl } from "../actions/publish-work-result/work-status.mjs";
import { buildInvestigationFailureComment } from "./automation-investigation-failure.mjs";
import {
  isTrustedAuthor,
  isUntrustedFeedbackBody,
  readCommentText,
  readIssueText,
  selectReporterContextComments,
} from "./automation-work-comments.mjs";
import { readLabelNames } from "./automation-work-markers.mjs";
import { downloadIssueArtifacts } from "./automation-work-ops.mjs";
import { fetchIssueComments } from "./automation-work-queue.mjs";

const EXPLORE_ONLY_ARTIFACTS = new Set(["explore.md"]);

const MAX_COMMENTS = 30;
const MAX_COMMENT_BODY_CHARS = 4000;
const TRUNCATION_SUFFIX = "\n[text after this point removed]";
const EXPLORATION_SUMMARY_MARKERS = ["<!-- automation-exploration -->"];
const RESEARCH_SUMMARY_MARKERS = [
  "<!-- automation-research -->",
  "<!-- automation-investigation-summary -->",
];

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
  execFileSyncFn,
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
  const rawComments = await fetchIssueComments(github, context.repo, issueNumber);
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const selectedRawComments = selectReporterContextComments(
    rawComments,
    issue.user,
    corePkg,
    trustedList,
  ).slice(-MAX_COMMENTS);
  const trustedIssueContext =
    !isUntrustedFeedbackBody(issue.body) &&
    isTrustedAuthor(issue.user, issue.author_association, trustedList) &&
    selectedRawComments.every(
      (c) =>
        !isUntrustedFeedbackBody(c.body) &&
        isTrustedAuthor(
          c.author ?? c.user,
          c.authorAssociation ?? c.author_association,
          trustedList,
        ),
    );
  const comments = selectedRawComments.map((c) => {
    const author = c.author ?? c.user;
    return {
      id: c.databaseId ?? c.id ?? null,
      author: author.login,
      author_type: author.__typename ?? author.type,
      created_at: c.createdAt ?? c.created_at ?? "",
      body: truncateCommentBody(readCommentText(corePkg, c, trustedList)),
    };
  });
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  const stagedArtifacts =
    String(env.INVESTIGATION_MODE || "")
      .trim()
      .toLowerCase() === "research"
      ? downloadIssueArtifacts({
          issueNumber,
          repo: context.repo,
          artifactsDir: env.CONTEXT_DIR,
          token: env.GH_TOKEN,
          disabled: env.GH_ARTIFACTS_DISABLED === "true",
          ghBin: env.GH_BIN || "gh",
          execFileSyncFn,
          core,
          allowedNames: EXPLORE_ONLY_ARTIFACTS,
        })
      : [];
  const exploreFile = stagedArtifacts.includes("explore.md")
    ? path.join(env.CONTEXT_DIR, "explore.md")
    : "";
  const exploreArtifact = exploreFile ? fs.readFileSync(exploreFile, "utf8").trim() : "";
  const payload = {
    kind: "investigation",
    issue_number: issueNumber,
    command_label: env.COMMAND_LABEL,
    ...(env.INVESTIGATION_BRANCH ? { investigation_branch: env.INVESTIGATION_BRANCH } : {}),
    ...readIssueText(corePkg, issue, core, trustedList),
    labels: readLabelNames(issue.labels),
    comments,
    comments_not_shown: rawComments.length - comments.length,
    ...(stagedArtifacts.length > 0 ? { staged_artifacts: stagedArtifacts } : {}),
    ...(exploreArtifact ? { explore_artifact: exploreArtifact } : {}),
  };
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, "context.json"),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
  core.setOutput("trusted-issue-context", String(trustedIssueContext));
  core.setOutput(
    "artifact-name",
    `automation-investigation-context-${issueNumber}-${env.RUN_ATTEMPT}`,
  );
}

export function stageInvestigationFiles({ core, env = process.env }) {
  fs.mkdirSync(env.STAGE_DIR, { recursive: true });
  let pivot = env.PRECHECK_PIVOT === "true";
  const events = [];
  const summaries = {};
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
    if (typeof payload.markdown === "string" && payload.markdown.trim() !== "") {
      fs.writeFileSync(
        path.join(env.STAGE_DIR, targetName),
        `${payload.markdown.trim()}\n`,
        "utf8",
      );
      events.push(evt);
      summaries[targetName] = {
        summary: payload.summary,
        affectedFiles: payload.affected_files,
      };
    }
  }
  core.setOutput("pivot", String(pivot));
  core.setOutput("events", events.join(","));
  core.setOutput("summaries", JSON.stringify(summaries));
}

export async function postInvestigationComment({ github, context, env = process.env }) {
  const issueNumber = Number(env.ISSUE_NUMBER);
  if (!env.COMMENT_OUT || !fs.existsSync(env.COMMENT_OUT)) return;
  const body = fs.readFileSync(env.COMMENT_OUT, "utf8");
  const events = (env.EVENTS || "").split(",").filter(Boolean);
  const markers =
    events.includes("explored") && !events.includes("researched")
      ? EXPLORATION_SUMMARY_MARKERS
      : RESEARCH_SUMMARY_MARKERS;
  await upsertStickyComment({
    github,
    repo: context.repo,
    issueNumber,
    body,
    markers,
    tolerateNotFound: true,
  });
}

export async function emitInvestigationEvents({ github, context, core, env = process.env }) {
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
    if (investigationFailedEmpty && typeof github?.rest?.issues?.createComment === "function") {
      const failureBody = buildInvestigationFailureComment({
        commandLabel: env.COMMAND_LABEL,
        runExplore,
        runResearch,
        exploreFailureClass,
        researchFailureClass,
        exploreOutcome,
        researchOutcome,
        runUrl: buildRunUrl(context),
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
    const labelsToRemove =
      env.COMMAND_LABEL === "all"
        ? [...(runExplore ? ["needs-exploration"] : []), ...(runResearch ? ["needs-research"] : [])]
        : env.COMMAND_LABEL && env.COMMAND_LABEL !== "prune"
          ? [env.COMMAND_LABEL]
          : [];
    for (const labelName of labelsToRemove) {
      try {
        await github.rest.issues.removeLabel({
          ...context.repo,
          issue_number: issueNumber,
          name: labelName,
        });
        labelsRemoved.push(labelName);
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
