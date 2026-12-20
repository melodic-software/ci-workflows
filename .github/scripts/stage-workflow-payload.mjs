import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { runPrPayloadAction } from "./stage-pr-payloads.mjs";
import { runWave1cPayloadAction } from "./stage-wave1c-payloads.mjs";

function writeGithubOutput(outputPath, content) {
  if (!content) return;
  if (outputPath) {
    fs.appendFileSync(outputPath, content, "utf8");
  } else {
    process.stdout.write(content);
  }
}

export function stageWorkflowPayload(kind, env = process.env) {
  const prOutput = runPrPayloadAction(kind, env);
  if (prOutput !== null) {
    if (kind === "diff-meta-base-sha") return prOutput;
    writeGithubOutput(env.GITHUB_OUTPUT, prOutput);
    return "";
  }
  const wave1cOutput = runWave1cPayloadAction(kind, env);
  if (wave1cOutput !== null) {
    writeGithubOutput(env.GITHUB_OUTPUT, wave1cOutput);
    return "";
  }

  if (kind === "yamlfmt-opt-in") {
    const rootDir = env.GITHUB_WORKSPACE || process.cwd();
    const candidates = env.CONFIG_PATH
      ? [env.CONFIG_PATH]
      : ["automation.json", ".github/automation.json"];
    let enabled = false;
    for (const candidate of candidates) {
      const abs = path.resolve(rootDir, candidate);
      if (!fs.existsSync(abs)) continue;
      const raw = JSON.parse(fs.readFileSync(abs, "utf8"));
      const tools = raw?.checks?.tools;
      if (Array.isArray(tools)) {
        enabled = tools.includes("yamlfmt");
      } else if (tools && typeof tools === "object") {
        enabled = typeof tools.yamlfmt === "boolean" && tools.yamlfmt;
      }
      break;
    }
    writeGithubOutput(
      env.GITHUB_OUTPUT,
      `enabled=${enabled ? "true" : "false"}\n`,
    );
    return "";
  }

  if (kind === "checks-outcome-payload") {
    const outcomes = {
      "change-detection": env.DETECT,
      configuration: env.CONFIGURATION,
      "comment-lint": env.COMMENT_LINT,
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
      "max-file-lines": env.MAX_FILE_LINES,
      ...(env.POLICY_RATCHETS !== undefined
        ? { "policy-ratchets": env.POLICY_RATCHETS }
        : {}),
      "osv-scanner": env.OSV_SCANNER,
      biome: env.BIOME,
      ruff: env.RUFF,
      knip: env.KNIP,
      vulture: env.VULTURE,
      ...(env.AST_GREP !== undefined
        ? { "ast-grep": env.AST_GREP || "skipped" }
        : {}),
      ...(env.GOLANGCI !== undefined
        ? { golangci: env.GOLANGCI || "skipped" }
        : {}),
      ...(env.TY !== undefined ? { ty: env.TY || "skipped" } : {}),
      ...(env.HADOLINT !== undefined
        ? { hadolint: env.HADOLINT || "skipped" }
        : {}),
      ...(env.YAMLLINT !== undefined
        ? { yamllint: env.YAMLLINT || "skipped" }
        : {}),
      ...(env.YAMLFMT !== undefined
        ? { yamlfmt: env.YAMLFMT || "skipped" }
        : {}),
      ...(env.TOMBI !== undefined ? { tombi: env.TOMBI || "skipped" } : {}),
      ...(env.TSC !== undefined ? { tsc: env.TSC || "skipped" } : {}),
      ...(env.PYRIGHT !== undefined
        ? { pyright: env.PYRIGHT || "skipped" }
        : {}),
      ...(env.SHFMT !== undefined ? { shfmt: env.SHFMT || "skipped" } : {}),
      ...(env.PSSCRIPTANALYZER !== undefined
        ? { psscriptanalyzer: env.PSSCRIPTANALYZER || "skipped" }
        : {}),
      ...(env.DOTNET_FORMAT !== undefined
        ? { "dotnet-format": env.DOTNET_FORMAT || "skipped" }
        : {}),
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
    const fp = env.ARTIFACT_NAME
      ? path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME)
      : "";
    if (fp && env.PUSHED === "true" && env.BRANCH && fs.existsSync(fp)) {
      const data = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (String(data.status || "needs-human") === "ready") {
        let requiredSections;
        try {
          const p = JSON.parse(env.REQUIRED_SECTIONS || "[]");
          if (Array.isArray(p) && p.length > 0) {
            requiredSections = p
              .map((s) => String(s || "").trim())
              .filter(Boolean);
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
    writeGithubOutput(
      env.GITHUB_OUTPUT,
      `should-normalize=${String(should)}\n`,
    );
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
        stageDir: env.STAGE_DIR || "",
        outputFile: env.COMMENT_OUT,
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "simplify-gate-payload") {
    fs.writeFileSync(
      env.PROPOSALS_INPUT,
      JSON.stringify({
        aggregateResultJson: env.AGGREGATE_RESULT_JSON || "",
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "simplify-open-pr-payload") {
    const batch = env.TARGET_BATCH || "0";
    const candidates = env.PROPOSAL_CANDIDATES || "0";
    const opened = env.PROPOSALS_OPENED || "0";
    writeGithubOutput(env.GITHUB_OUTPUT, `proposals-queued=${candidates}\n`);
    fs.writeFileSync(
      env.SUMMARY_PAYLOAD,
      JSON.stringify({
        stageId: `${env.STAGE_LABEL || "simplify"} (conwip-replenishment)`,
        status: "pass",
        summary: `Target replenishment batch ${batch} with ${candidates} proposal candidate(s), ${opened} proposal(s) opened`,
        metrics: {
          targetReplenishmentBatch: Number(batch),
          proposalCandidates: Number(candidates),
          rootCauseProposalsOpened: Number(opened),
        },
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "unblock-stage-context") {
    const contextDir = env.CONTEXT_DIR;
    fs.mkdirSync(contextDir, { recursive: true });
    fs.copyFileSync(
      env.EVAL_PAYLOAD_FILE,
      path.join(contextDir, "context.json"),
    );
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
    writeGithubOutput(env.GITHUB_OUTPUT, `artifact-name=${artifact}\n`);
    return "";
  }

  if (kind === "simplify-eval-payload") {
    const outFile =
      env.OUT_ARTIFACT && env.OUT_DIR
        ? path.join(env.OUT_DIR, env.OUT_ARTIFACT)
        : "";
    const hasOut = outFile !== "" && fs.existsSync(outFile);
    fs.writeFileSync(
      env.EVAL_PAYLOAD,
      JSON.stringify({
        mode: "evaluate-result",
        structuredOutputFile: hasOut ? outFile : "",
        hasPatchArtifact: Boolean(env.PATCH_ARTIFACT),
        headSha: env.HEAD_SHA || "",
        baseBranch: env.BASE_BRANCH || "main",
        prBodyFile: env.PR_BODY_FILE || "",
        stickyCommentFile: env.STICKY_COMMENT_FILE || "",
        ...(env.PR_NUMBER ? { prNumber: Number(env.PR_NUMBER) } : {}),
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "tidy-eval-payload") {
    const outFile =
      env.OUT_ARTIFACT && env.OUT_DIR
        ? path.join(env.OUT_DIR, env.OUT_ARTIFACT)
        : "";
    const hasOut = outFile !== "" && fs.existsSync(outFile);
    const parsedClones = Number(env.ADVISORY_CLONES_COUNT || "0");
    fs.writeFileSync(
      env.EVAL_PAYLOAD,
      JSON.stringify({
        mode: "evaluate-result",
        structuredOutputFile: hasOut ? outFile : "",
        hasPatchArtifact: Boolean(env.PATCH_ARTIFACT),
        headSha: env.HEAD_SHA || "",
        baseBranch: env.BASE_BRANCH || "main",
        advisoryCloneCount: Number.isFinite(parsedClones) ? parsedClones : 0,
        prBodyFile: env.PR_BODY_FILE || "",
        stickyCommentFile: env.STICKY_COMMENT_FILE || "",
      }),
      "utf8",
    );
    return "";
  }

  throw new Error(`Unsupported stage-workflow-payload kind: ${kind}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const kind = process.argv[2] || "";
  const out = stageWorkflowPayload(kind, process.env);
  if (out) process.stdout.write(out);
}
