import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { appendGithubOutputRaw } from "#automation-core/runtime";
import { REPO_CODE_STATIC_ANALYSIS_TOOLS, STATIC_ANALYSIS_TOOLS } from "#automation-core/types";

import { runArchitecturePayloadAction } from "./stage-architecture-payloads.mjs";
import { stageOwnerStops } from "./stage-owner-stops.mjs";
import { runPrPayloadAction } from "./stage-pr-payloads.mjs";

const CHECKS = [
  "change-detection",
  "configuration",
  "automation-config-schema",
  "dependabot-config-schema",
  "workflow-schemas",
  "review-prompt-overrides",
  "comment-lint",
  "typos",
  "gitleaks",
  "editorconfig",
  "markdown",
  "shellcheck",
  "actionlint",
  "exec-bit",
  "machine-specific-paths",
  "eol-renormalize",
  "comment-hygiene",
  "lychee-offline",
  "estate-extras",
  "max-file-lines",
  "policy-ratchets",
  "managed-files-guard",
  "zizmor-config",
  "zizmor",
  "actions-lock",
  "runner-roles",
  "workflow-policies",
  "policy-literals",
  "glossary-policy",
  "adr-policy",
  "language-coverage",
  "shared-files",
  ...STATIC_ANALYSIS_TOOLS,
  "tsc",
  "pyright",
  "shfmt",
  "psscriptanalyzer",
  "dotnet-format",
];

const STEP_IDS = new Map([
  ["change-detection", "detect"],
  ...REPO_CODE_STATIC_ANALYSIS_TOOLS.map((tool) => [tool, "static_analysis"]),
]);
const stepIdOf = (check) => STEP_IDS.get(check) ?? check.replaceAll("-", "_");

function readComputedOutcomes(lines) {
  const outcomes = new Map(
    lines
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("=")),
  );
  const unknown = [...outcomes.keys()].filter((check) => !CHECKS.includes(check));
  if (unknown.length > 0) {
    throw new Error(
      `computed-outcomes names unknown checks, so their failures would not count: ${unknown.join(", ")}. Fix: in the caller, use a name from CHECKS in .github/scripts/stage-workflow-payload.mjs, or add the new check to CHECKS. Not a fix: removing the line.`,
    );
  }
  return outcomes;
}

const isSwitchedOff = (tool, options = {}) =>
  ["osv-scanner-options-json", "repo-code-static-analysis-options-json"].some(
    (name) => JSON.parse(options.outputs?.[name] || "{}")[`${tool}-enabled`] === "false",
  );

function readToolOutcome(tool, step, options) {
  if (!step || step.outcome === "skipped") return step?.outcome;
  const reported = JSON.parse(step.outputs?.outcomes || "{}")?.[`${tool}-outcome`];
  return reported || (isSwitchedOff(tool, options) ? "skipped" : "not-judged");
}

function readCheckOutcome(computed, steps, check) {
  const step = steps[stepIdOf(check)];
  const reported = STATIC_ANALYSIS_TOOLS.includes(check)
    ? readToolOutcome(check, step, steps.opts)
    : step?.outcome;
  const outcome = computed.get(check) ?? reported;
  if (outcome === "failure" && step?.outputs?.judged === "false") return "not-judged";
  return outcome === "" ? "skipped" : outcome;
}

function writeChecksOutcomePayload(env) {
  const steps = JSON.parse(env.STEPS || "{}");
  const computed = readComputedOutcomes(env.COMPUTED_OUTCOMES || "");
  fs.writeFileSync(
    env.OUTCOME_PAYLOAD,
    JSON.stringify({
      configPath: env.CONFIG_PATH || "automation.json",
      outcomes: Object.fromEntries(
        CHECKS.map((check) => [check, readCheckOutcome(computed, steps, check)]),
      ),
    }),
    "utf8",
  );
}

function writeCleanupEvalPayload(env, { advisoryCloneCount, prNumber }) {
  const outFile = env.OUT_ARTIFACT && env.OUT_DIR ? path.join(env.OUT_DIR, env.OUT_ARTIFACT) : "";
  fs.writeFileSync(
    env.EVAL_PAYLOAD,
    JSON.stringify({
      mode: "evaluate-result",
      structuredOutputFile: outFile && fs.existsSync(outFile) ? outFile : "",
      hasPatchArtifact: Boolean(env.PATCH_ARTIFACT),
      headSha: env.HEAD_SHA || "",
      baseBranch: env.BASE_BRANCH || "main",
      advisoryCloneCount,
      prBodyFile: env.PR_BODY_FILE || "",
      stickyCommentFile: env.STICKY_COMMENT_FILE || "",
      prNumber,
    }),
    "utf8",
  );
}

function readRequiredSections(raw) {
  try {
    const sections = JSON.parse(raw || "[]");
    if (!Array.isArray(sections)) return [];
    return sections.map((section) => String(section || "").trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function readPushedWork(env) {
  const file = env.ARTIFACT_NAME ? path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME) : "";
  const isPushed = file && env.PUSHED === "true" && env.BRANCH && fs.existsSync(file);
  return isPushed ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

function describeVerification(work, legLabel) {
  const commands = Array.isArray(work?.verification_commands)
    ? work.verification_commands.filter((cmd) => typeof cmd === "string" && cmd.trim() !== "")
    : [];
  const command = commands[0];
  return command
    ? { verificationNote: `Ran \`${command}\` inside the isolated ${legLabel} leg.` }
    : { unverified: [`The ${legLabel} leg reported no verification command.`] };
}

function stageWorkPush(env) {
  const work = readPushedWork(env);
  const isReady = work.status === "ready";
  if (isReady) {
    const requiredSections = readRequiredSections(env.REQUIRED_SECTIONS);
    fs.writeFileSync(
      env.NORMALIZE_INPUT,
      JSON.stringify({
        body: String(work.pr_body || ""),
        ...(requiredSections.length > 0 ? { requiredSections } : {}),
        summary: String(work.summary || ""),
        issueNumber: (env.SELECTED_ISSUE || "").trim(),
        risk: work.risk,
        ...describeVerification(work, env.LEG_LABEL || "work implementation"),
        outputFile: env.NORMALIZED_BODY_FILE,
      }),
      "utf8",
    );
  }
  appendGithubOutputRaw(`should-normalize=${String(isReady)}\n`, env.GITHUB_OUTPUT);
}

function writeInvestigationPushPayload(env) {
  const events = (env.EVENTS || "").split(",").filter(Boolean);
  const artifacts = [
    ...(events.includes("explored") ? ["explore.md"] : []),
    ...(events.includes("researched") ? ["research.md"] : []),
  ];
  fs.writeFileSync(
    env.COMMENT_PAYLOAD,
    JSON.stringify({
      issueNumber: env.ISSUE_NUMBER || "",
      ...(env.INVESTIGATION_BRANCH ? { branch: env.INVESTIGATION_BRANCH } : {}),
      owner: env.OWNER || "",
      repo: env.REPO || "",
      commandLabel: env.COMMAND_LABEL || "",
      events,
      artifacts,
      pivot: env.PIVOT === "true",
      summaries: JSON.parse(env.SUMMARIES || "{}"),
      stageDir: env.STAGE_DIR || "",
      outputFile: env.COMMENT_OUT,
    }),
    "utf8",
  );
}

function describeStaleBaseConflict(env) {
  if (String(env.STALE_BASE_OUTCOME || "").trim() !== "conflict") return "";
  const message = String(env.STALE_BASE_MESSAGE || "").trim() || "merge conflict";
  return `\n\n## Stale-base merge conflict\nAutomatic base merge returned HTTP 409 (${message}). Resolve the merge conflicts against the base branch and ensure checks pass.`;
}

function stageUnblockContext(env) {
  const contextDir = env.CONTEXT_DIR;
  stageOwnerStops(env);
  fs.copyFileSync(env.EVAL_PAYLOAD_FILE, path.join(contextDir, "context.json"));
  fs.writeFileSync(
    path.join(contextDir, "unblock-context.md"),
    `${env.UNBLOCK_PROMPT || ""}${describeStaleBaseConflict(env)}\n`,
    "utf8",
  );
  const artifact = `${env.ARTIFACT_PREFIX || "automation-unblock-context"}-${env.PR_NUMBER}-${env.RUN_ATTEMPT}`;
  appendGithubOutputRaw(`artifact-name=${artifact}\n`, env.GITHUB_OUTPUT);
}

function writeSimplifyEvalPayload(env) {
  writeCleanupEvalPayload(env, { prNumber: env.PR_NUMBER ? Number(env.PR_NUMBER) : undefined });
}

function writeTidyEvalPayload(env) {
  const parsedClones = Number(env.ADVISORY_CLONES_COUNT?.trim() || Number.NaN);
  writeCleanupEvalPayload(env, {
    advisoryCloneCount: Number.isFinite(parsedClones) ? parsedClones : undefined,
  });
}

const STAGERS = new Map([
  ["checks-outcome-payload", writeChecksOutcomePayload],
  ["work-push-payload", stageWorkPush],
  ["investigation-push-payload", writeInvestigationPushPayload],
  ["unblock-stage-context", stageUnblockContext],
  ["simplify-eval-payload", writeSimplifyEvalPayload],
  ["tidy-eval-payload", writeTidyEvalPayload],
]);

export function stageWorkflowPayload(kind, env = process.env) {
  const output = runPrPayloadAction(kind, env) ?? runArchitecturePayloadAction(kind, env);
  if (kind === "diff-meta-base-sha") return output;
  if (output !== null) {
    appendGithubOutputRaw(output, env.GITHUB_OUTPUT);
    return "";
  }
  const stagePayload = STAGERS.get(kind);
  if (!stagePayload) throw new Error(`Unsupported stage-workflow-payload kind: ${kind}`);
  stagePayload(env);
  return "";
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const kind = process.argv[2] || "";
  const out = stageWorkflowPayload(kind, process.env);
  if (out) process.stdout.write(out);
}
