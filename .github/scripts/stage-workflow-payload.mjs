import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { appendGithubOutputRaw } from "#automation-core/runtime";

import { runPrPayloadAction } from "./stage-pr-payloads.mjs";
import { runWave1cPayloadAction } from "./stage-wave1c-payloads.mjs";

const blankAsSkipped = (value) => (value === "" ? "skipped" : value);
const failureWithoutJudging = (outcome, judged) =>
  outcome === "failure" && judged !== "true" ? "not-judged" : outcome;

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

export function stageWorkflowPayload(kind, env = process.env) {
  const prOutput = runPrPayloadAction(kind, env);
  if (prOutput !== null) {
    if (kind === "diff-meta-base-sha") return prOutput;
    appendGithubOutputRaw(prOutput, env.GITHUB_OUTPUT);
    return "";
  }
  const wave1cOutput = runWave1cPayloadAction(kind, env);
  if (wave1cOutput !== null) {
    appendGithubOutputRaw(wave1cOutput, env.GITHUB_OUTPUT);
    return "";
  }

  if (kind === "checks-outcome-payload") {
    const outcomes = {
      "change-detection": env.DETECT,
      configuration: env.CONFIGURATION,
      "automation-config-schema": blankAsSkipped(env.AUTOMATION_CONFIG_SCHEMA),
      "dependabot-config-schema": blankAsSkipped(env.DEPENDABOT_CONFIG_SCHEMA),
      "workflow-schemas": blankAsSkipped(env.WORKFLOW_SCHEMAS),
      "comment-lint": failureWithoutJudging(env.COMMENT_LINT, env.COMMENT_LINT_JUDGED),
      typos: env.TYPOS,
      gitleaks: env.GITLEAKS,
      editorconfig: env.EDITORCONFIG,
      markdown: env.MARKDOWN,
      shellcheck: env.SHELLCHECK,
      actionlint: env.ACTIONLINT,
      "exec-bit": env.EXEC_BIT,
      "machine-specific-paths": env.MACHINE_SPECIFIC_PATHS,
      "eol-renormalize": env.EOL_RENORMALIZE,
      "comment-hygiene": env.COMMENT_HYGIENE,
      "lychee-offline": env.LYCHEE_OFFLINE,
      "check-jsonschema": env.CHECK_JSONSCHEMA,
      "estate-extras": blankAsSkipped(env.ESTATE_EXTRAS),
      "max-file-lines": env.MAX_FILE_LINES,
      "policy-ratchets": env.POLICY_RATCHETS,
      "osv-scanner": env.OSV_SCANNER,
      "managed-files-guard": blankAsSkipped(env.MANAGED_FILES_GUARD),
      "zizmor-config": blankAsSkipped(env.ZIZMOR_CONFIG),
      zizmor: blankAsSkipped(env.ZIZMOR),
      "actions-lock": blankAsSkipped(env.ACTIONS_LOCK),
      "runner-roles": blankAsSkipped(env.RUNNER_ROLES),
      "workflow-policies": blankAsSkipped(env.WORKFLOW_POLICIES),
      "policy-literals": blankAsSkipped(env.POLICY_LITERALS),
      biome: env.BIOME,
      ruff: env.RUFF,
      knip: env.KNIP,
      "ast-grep": blankAsSkipped(env.AST_GREP),
      golangci: blankAsSkipped(env.GOLANGCI),
      ty: blankAsSkipped(env.TY),
      hadolint: blankAsSkipped(env.HADOLINT),
      yamllint: blankAsSkipped(env.YAMLLINT),
      tombi: blankAsSkipped(env.TOMBI),
      tsc: failureWithoutJudging(blankAsSkipped(env.TSC), env.TSC_JUDGED),
      pyright: blankAsSkipped(env.PYRIGHT),
      shfmt: blankAsSkipped(env.SHFMT),
      psscriptanalyzer: blankAsSkipped(env.PSSCRIPTANALYZER),
      "dotnet-format": blankAsSkipped(env.DOTNET_FORMAT),
    };
    fs.writeFileSync(
      env.OUTCOME_PAYLOAD,
      JSON.stringify({
        configPath: env.CONFIG_PATH || "automation.json",
        outcomes,
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "work-push-payload") {
    let should = false;
    const fp = env.ARTIFACT_NAME ? path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME) : "";
    if (fp && env.PUSHED === "true" && env.BRANCH && fs.existsSync(fp)) {
      const data = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (String(data.status || "needs-human") === "ready") {
        let requiredSections;
        try {
          const p = JSON.parse(env.REQUIRED_SECTIONS || "[]");
          if (Array.isArray(p) && p.length > 0) {
            requiredSections = p.map((s) => String(s || "").trim()).filter(Boolean);
          }
        } catch {}
        const tdd = data.tdd_proof || {};
        const cmd = tdd.test_command || tdd.proof_command;
        const bt = String.fromCharCode(96);
        const legLabel = env.LEG_LABEL || "work implementation";
        const verificationNote = cmd
          ? `Ran ${bt}${cmd}${bt} inside the isolated ${legLabel} leg.`
          : `Verified inside the isolated ${legLabel} leg prior to patch export.`;
        fs.writeFileSync(
          env.NORMALIZE_INPUT,
          JSON.stringify({
            body: String(data.pr_body || ""),
            ...(requiredSections?.length ? { requiredSections } : {}),
            summary: String(data.summary || ""),
            issueNumber: (env.SELECTED_ISSUE || "").trim(),
            verificationNote,
            outputFile: env.NORMALIZED_BODY_FILE,
          }),
          "utf8",
        );
        should = true;
      }
    }
    appendGithubOutputRaw(`should-normalize=${String(should)}\n`, env.GITHUB_OUTPUT);
    return "";
  }

  if (kind === "investigation-push-payload") {
    const branchKey = env.INVESTIGATION_BRANCH || "";
    fs.writeFileSync(
      env.COMMENT_PAYLOAD,
      JSON.stringify({
        branch: branchKey,
        owner: env.OWNER || "",
        repo: env.REPO || "",
        commandLabel: env.COMMAND_LABEL || "",
        events: (env.EVENTS || "").split(",").filter(Boolean),
        pivot: env.PIVOT === "true",
        summaries: JSON.parse(env.SUMMARIES || "{}"),
        stageDir: env.STAGE_DIR || "",
        outputFile: env.COMMENT_OUT,
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "unblock-stage-context") {
    const contextDir = env.CONTEXT_DIR;
    fs.mkdirSync(contextDir, { recursive: true });
    fs.copyFileSync(env.EVAL_PAYLOAD_FILE, path.join(contextDir, "context.json"));
    const basePrompt = env.UNBLOCK_PROMPT || "";
    const staleBaseOutcome = String(env.STALE_BASE_OUTCOME || "").trim();
    const staleBaseMessage = String(env.STALE_BASE_MESSAGE || "").trim();
    const conflictNote =
      staleBaseOutcome === "conflict"
        ? `\n\n## Stale-base merge conflict\nAutomatic base merge returned HTTP 409 (${staleBaseMessage || "merge conflict"}). Resolve the merge conflicts against the base branch and ensure checks pass.`
        : "";
    fs.writeFileSync(
      path.join(contextDir, "unblock-context.md"),
      `${basePrompt}${conflictNote}\n`,
      "utf8",
    );
    const artifact = `${env.ARTIFACT_PREFIX || "automation-unblock-context"}-${env.PR_NUMBER}-${env.RUN_ATTEMPT}`;
    appendGithubOutputRaw(`artifact-name=${artifact}\n`, env.GITHUB_OUTPUT);
    return "";
  }

  if (kind === "simplify-eval-payload") {
    writeCleanupEvalPayload(env, {
      prNumber: env.PR_NUMBER ? Number(env.PR_NUMBER) : undefined,
    });
    return "";
  }

  if (kind === "tidy-eval-payload") {
    const parsedClones = Number(env.ADVISORY_CLONES_COUNT || "0");
    writeCleanupEvalPayload(env, {
      advisoryCloneCount: Number.isFinite(parsedClones) ? parsedClones : 0,
    });
    return "";
  }

  throw new Error(`Unsupported stage-workflow-payload kind: ${kind}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const kind = process.argv[2] || "";
  const out = stageWorkflowPayload(kind, process.env);
  if (out) process.stdout.write(out);
}
