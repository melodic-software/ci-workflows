/**
 * Thin CLI adapter for `.github/actions/run-factory-core/action.yml`.
 * Delegates all configuration, policy, soundness, and summary rendering to `@factory/core`.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  aggregateBufferedFindings,
  allocateWipSlots,
  appendJsonlRecord,
  assertSoundStageReport,
  buildFactorySpanAttributes,
  buildLaneOutcomeEvent,
  buildOtlpSpanRecord,
  buildUnblockPrompt,
  classifyDependabotPr,
  computeKpiRollup,
  DEFAULT_CONFIG_PATH,
  DEFAULT_FACTORY_CONFIG,
  deriveTraceContext,
  evaluateAutoMergeEligibility,
  evaluateChecksOutcome,
  evaluateConwipReplenishment,
  evaluateSimplifyCadence,
  evaluateUnblockEligibility,
  exportOtlpPayload,
  formatKpiRollupNdjson,
  loadConfig,
  MAX_SHARDS,
  mergeRawAndNumstat,
  PROVIDER_CREDENTIAL_ENV,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  parseScopeKnowledgeBase,
  partitionPrDiff,
  planStageExecution,
  reducePrPipelineVerdicts,
  renderKpiRollupMarkdown,
  renderPrVerdictComment,
  renderStageStepSummary,
  renderUnblockStickyComment,
  resolveAgentAdapter,
  resolveStageAdapterConfig,
  SUPPORTED_PROVIDERS,
  scoreMergeRisk,
  selectPathsForPatchFetch,
  shouldSkipSpecVerify,
  splitUnifiedDiffByFile,
  triageBotThreads,
  writeStepSummary,
} from "../../../packages/factory-core/src/index.mjs";

const BUNDLED_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

const DEFAULT_STAGE_ROUTING = Object.freeze({
  intake: Object.freeze({
    model: "sonnet",
    effort: "medium",
    maxTurns: 20,
    prompt: "packages/factory-core/src/slices/intake/intake-triage.md",
  }),
  dossier: Object.freeze({
    model: "sonnet",
    effort: "medium",
    maxTurns: 25,
    prompt: "packages/factory-core/src/slices/dossier/dossier-explore.md",
  }),
  work: Object.freeze({
    model: "opus",
    effort: "high",
    maxTurns: 60,
    prompt: "packages/factory-core/src/slices/work/work-resolve.md",
    prePushSimplify: true,
  }),
  "code-review": Object.freeze({
    model: "sonnet",
    effort: "high",
    maxTurns: 25,
    prompt: "packages/factory-core/src/slices/pr-pipeline/code-review.md",
  }),
  "security-review": Object.freeze({
    model: "opus",
    effort: "high",
    maxTurns: 25,
    prompt: "packages/factory-core/src/slices/pr-pipeline/security-review.md",
  }),
  "spec-verify": Object.freeze({
    model: "sonnet",
    effort: "high",
    maxTurns: 30,
    prompt: "packages/factory-core/src/slices/pr-pipeline/spec-verify.md",
  }),
  unblock: Object.freeze({
    model: "opus",
    effort: "high",
    maxTurns: 40,
    prompt: "packages/factory-core/src/slices/pr-pipeline/unblock-fix.md",
  }),
  sweep: Object.freeze({
    model: "sonnet",
    effort: "medium",
    maxTurns: 40,
    prompt: "packages/factory-core/src/slices/sweep/sweep-simplify.md",
  }),
});

/**
 * Append key-value pairs safely to `$GITHUB_OUTPUT`.
 * @param {Record<string, string>} outputs
 * @param {string | undefined} outputFile
 */
function writeOutputs(outputs, outputFile) {
  if (!outputFile) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    const text = String(value);
    if (text.includes("\n") || text.includes("\r")) {
      const delimiter = `EOF_${key}_${process.pid}`;
      lines.push(`${key}<<${delimiter}`, text, delimiter);
    } else {
      lines.push(`${key}=${text}`);
    }
  }
  appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
}

/**
 * Resolve a safe relative path under `rootDir`, blocking path traversal and
 * symlink escapes via `realpathSync` on the target or its deepest existing ancestor.
 * @param {string} rootDir
 * @param {string} relativePath
 * @returns {string}
 */
function safeResolveWithin(rootDir, relativePath) {
  if (path.isAbsolute(relativePath)) {
    throw new Error(`path must be repository-relative: ${relativePath}`);
  }
  const base = realpathSync(path.resolve(rootDir));
  const target = path.resolve(base, relativePath);
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new Error(`path escapes root directory: ${relativePath}`);
  }
  let probe = target;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    if (realProbe !== base && !realProbe.startsWith(`${base}${path.sep}`)) {
      throw new Error(`symlink path escapes root directory: ${relativePath}`);
    }
  }
  return target;
}

/**
 * Resolve a prompt or schema file from the consumer workspace (when permitted),
 * falling back to the bundled `ci-workflows` repository default.
 * @param {string} workspaceDir
 * @param {string} bundledRoot
 * @param {string} relativePath
 * @param {{ readonly allowWorkspaceOverride?: boolean }} [options]
 * @returns {string}
 */
export function resolvePromptOrSchemaFile(
  workspaceDir,
  bundledRoot,
  relativePath,
  { allowWorkspaceOverride = true } = {},
) {
  if (allowWorkspaceOverride) {
    const consumerPath = safeResolveWithin(workspaceDir, relativePath);
    if (existsSync(consumerPath)) {
      return consumerPath;
    }
  }
  const bundledPath = safeResolveWithin(bundledRoot, relativePath);
  if (existsSync(bundledPath)) {
    return bundledPath;
  }
  throw new Error(
    `file not found in workspace or bundled defaults: ${relativePath}`,
  );
}

/**
 * Load 3-tier `.factory.json` from `workspaceDir`, defaulting cleanly when absent.
 * @param {string} workspaceDir
 * @param {string} configPath
 */
export function loadWorkspaceConfig(
  workspaceDir,
  configPath = DEFAULT_CONFIG_PATH,
) {
  const fullPath = safeResolveWithin(workspaceDir, configPath);
  if (!existsSync(fullPath)) {
    return { config: DEFAULT_FACTORY_CONFIG, source: "defaults" };
  }
  const raw = readFileSync(fullPath, "utf8");
  const config = loadConfig({ [configPath]: raw }, { configPath });
  return { config, source: configPath };
}

/**
 * Read and parse a JSON payload file.
 * @param {string} payloadFile
 * @returns {Record<string, unknown>}
 */
function readPayload(payloadFile) {
  if (!payloadFile) {
    throw new Error("payload-file is required for this subcommand");
  }
  const parsed = JSON.parse(readFileSync(payloadFile, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("payload-file must contain a JSON object");
  }
  return parsed;
}

/**
 * Validate `custom-command` argv[0] when running under trusted-only mode (`allowWorkspaceOverride === false`):
 * must be an absolute path outside `workspaceDir` so an untrusted PR checkout cannot execute a workspace binary.
 * @param {readonly string[]} command
 * @param {string} workspaceDir
 */
function assertTrustedCustomCommandBinary(command, workspaceDir) {
  const binary = command[0];
  if (
    typeof binary !== "string" ||
    binary.trim() === "" ||
    binary.includes("\0") ||
    !path.isAbsolute(binary)
  ) {
    throw new Error(
      `trusted-only custom-command argv[0] must be an absolute path outside workspace (got "${String(binary)}")`,
    );
  }
  const normalizedSegments = binary.replaceAll("\\", "/").split("/");
  if (normalizedSegments.includes("..")) {
    throw new Error(
      `trusted-only custom-command argv[0] must not contain '..' segments: ${binary}`,
    );
  }
  const baseWorkspace = existsSync(workspaceDir)
    ? realpathSync(path.resolve(workspaceDir))
    : path.resolve(workspaceDir);
  const resolvedBinary = existsSync(binary)
    ? realpathSync(path.resolve(binary))
    : path.resolve(binary);
  if (
    resolvedBinary === baseWorkspace ||
    resolvedBinary.startsWith(`${baseWorkspace}${path.sep}`)
  ) {
    throw new Error(
      `trusted-only custom-command argv[0] must lie outside workspace: ${binary}`,
    );
  }
}

/**
 * Execute one `run-factory-core` subcommand and return outputs + optional summary.
 * @param {{
 *   readonly command: string;
 *   readonly workspaceDir: string;
 *   readonly bundledRoot?: string;
 *   readonly configPath?: string;
 *   readonly stage?: string;
 *   readonly promptFile?: string;
 *   readonly jsonSchemaFile?: string;
 *   readonly allowWorkspaceOverride?: boolean;
 *   readonly payloadFile?: string;
 * }} params
 */
export function executeCommand({
  command,
  workspaceDir,
  bundledRoot = BUNDLED_ROOT,
  configPath = DEFAULT_CONFIG_PATH,
  stage = "",
  promptFile = "",
  jsonSchemaFile = "",
  allowWorkspaceOverride = true,
  payloadFile = "",
}) {
  if (command === "resolve-config") {
    const { config, source } = loadWorkspaceConfig(workspaceDir, configPath);
    const stageToggle = stage ? config.stages[stage] : undefined;
    const stageRouting = stage ? config.routing.stages[stage] : undefined;
    const defaults =
      stage && Object.hasOwn(DEFAULT_STAGE_ROUTING, stage)
        ? DEFAULT_STAGE_ROUTING[
            /** @type {keyof typeof DEFAULT_STAGE_ROUTING} */ (stage)
          ]
        : { model: "sonnet", effort: "medium", maxTurns: 25, prompt: "" };
    const enabled =
      stageRouting?.enabled ?? stageToggle?.enabled ?? stage === "";
    const adapter = stageRouting?.adapter ?? config.routing.defaultAdapter;
    const model =
      stageRouting?.model ?? (adapter === "claude" ? defaults.model : "");
    const effort = stageRouting?.effort ?? defaults.effort;
    const maxTurns = stageRouting?.maxTurns ?? defaults.maxTurns;
    const prompt = stageRouting?.prompt ?? defaults.prompt;
    const prePushSimplify =
      stageRouting?.prePushSimplify ??
      (stage === "work" && config.conveyor.simplify.trigger === "pre-review"
        ? true
        : "prePushSimplify" in defaults
          ? Boolean(defaults.prePushSimplify)
          : false);
    const adapterCommand =
      stageRouting?.command && stageRouting.command.length > 0
        ? JSON.stringify(stageRouting.command)
        : "";
    const adapterCredentialEnv =
      PROVIDER_CREDENTIAL_ENV[adapter] ?? "ANTHROPIC_API_KEY";

    return {
      outputs: {
        "result-json": JSON.stringify(config),
        "stage-enabled": String(Boolean(enabled)),
        adapter: String(adapter),
        "adapter-command": adapterCommand,
        "adapter-credential-env": adapterCredentialEnv,
        model: String(model),
        effort: String(effort),
        "max-turns": String(maxTurns),
        prompt: String(prompt),
        "pre-push-simplify": String(Boolean(prePushSimplify)),
        "pipeline-execution-mode": String(config.pipeline.executionMode),
        "pipeline-stage-order": JSON.stringify(config.pipeline.stageOrder),
        "dossier-enabled": String(Boolean(config.conveyor.dossier.enabled)),
        "dossier-branch-prefix": String(config.conveyor.dossier.branchPrefix),
        "post-merge-simplify-every": String(
          config.conveyor.postMergeSimplifyEvery,
        ),
        "simplify-trigger": String(config.conveyor.simplify.trigger),
        "simplify-every-merges": String(config.conveyor.simplify.everyMerges),
        "simplify-interval-hours": String(
          config.conveyor.simplify.intervalHours,
        ),
        "conwip-enabled": String(Boolean(config.conveyor.conwip.enabled)),
        "conwip-low-water": String(config.conveyor.conwip.lowWater),
        "conwip-high-water": String(config.conveyor.conwip.highWater),
        "conwip-bypass-labels": JSON.stringify(
          config.conveyor.conwip.bypassLabels,
        ),
        "conwip-findings-threshold": String(
          config.conveyor.conwip.findingsBufferThreshold,
        ),
        "conwip-scope-memory-paths": JSON.stringify(
          config.conveyor.conwip.scopeMemoryPaths,
        ),
        "telemetry-otel": String(Boolean(config.telemetry.otel)),
        "telemetry-sink": String(config.telemetry.sink),
      },
      summaryMarkdown: renderStageStepSummary({
        stageId: stage || "resolve-config",
        status: enabled ? "pass" : "skip",
        summary: `Resolved factory configuration from ${source}`,
        metrics: {
          enabled: Boolean(enabled),
          model,
          effort,
          maxTurns,
        },
      }),
    };
  }

  if (command === "resolve-prompt") {
    if (!promptFile) {
      throw new Error("resolve-prompt requires prompt-file");
    }
    const resolvedPrompt = resolvePromptOrSchemaFile(
      workspaceDir,
      bundledRoot,
      promptFile,
      { allowWorkspaceOverride },
    );
    const resolvedSchema = jsonSchemaFile
      ? resolvePromptOrSchemaFile(workspaceDir, bundledRoot, jsonSchemaFile, {
          allowWorkspaceOverride,
        })
      : "";
    return {
      outputs: {
        "resolved-prompt-file": resolvedPrompt,
        "resolved-schema-file": resolvedSchema,
        "result-json": JSON.stringify({
          promptFile: resolvedPrompt,
          jsonSchemaFile: resolvedSchema,
        }),
      },
      summaryMarkdown: "",
    };
  }

  if (command === "score-merge-risk") {
    const payload = readPayload(payloadFile);
    const assessment = scoreMergeRisk(/** @type {any} */ (payload));
    const skipDecision = shouldSkipSpecVerify({
      files: /** @type {any} */ (payload.files ?? []),
      ...(Array.isArray(payload.skipPaths)
        ? { skipPaths: payload.skipPaths }
        : {}),
      filesTruncated: Boolean(payload.filesTruncated),
    });
    return {
      outputs: {
        "result-json": JSON.stringify({
          assessment,
          specVerifySkip: skipDecision,
        }),
        "merge-risk-tier": assessment.tier,
        "merge-risk-score": String(assessment.score),
        "merge-risk-escalated": String(assessment.escalateToLlm),
        "spec-verify-skip": String(skipDecision.skip),
      },
      summaryMarkdown: renderStageStepSummary({
        stageId: "merge-risk",
        status: "pass",
        summary: `Deterministic merge risk: ${assessment.tier} (${assessment.score}/100)`,
        metrics: {
          tier: assessment.tier,
          score: assessment.score,
          escalateToLlm: assessment.escalateToLlm,
          filesAnalyzed: assessment.filesAnalyzed,
          specVerifySkip: skipDecision.skip,
        },
      }),
    };
  }

  if (command === "allocate-wip-slots") {
    const payload = readPayload(payloadFile);
    const allocation = allocateWipSlots(/** @type {any} */ (payload));
    const first = allocation.assignments[0];
    return {
      outputs: {
        "result-json": JSON.stringify(allocation),
        "selected-issue": first ? String(first.issueNumber) : "",
        "slot-id": first ? first.slotId : "",
        "conwip-state": allocation.conwipState,
      },
      summaryMarkdown: renderStageStepSummary({
        stageId: "wip-slot-allocation",
        status: allocation.saturated ? "skip" : "pass",
        summary: first
          ? `Allocated ${first.slotId} to issue #${first.issueNumber}`
          : "No eligible issue allocated",
        metrics: {
          activeCount: allocation.activeCount,
          maxConcurrent: allocation.maxConcurrent,
          availableSlots: allocation.availableSlots,
          conwipState: allocation.conwipState,
        },
      }),
    };
  }

  if (command === "triage-bot-threads") {
    const payload = readPayload(payloadFile);
    const summary = triageBotThreads(
      /** @type {any} */ (payload.threads ?? []),
    );
    return {
      outputs: {
        "result-json": JSON.stringify(summary),
        "auto-resolve-ids": JSON.stringify(summary.autoResolveIds),
        "fix-required-ids": JSON.stringify(summary.fixRequiredIds),
        "escalate-human-ids": JSON.stringify(summary.escalateHumanIds),
        "invariant-protected-count": String(summary.invariantProtectedCount),
      },
      summaryMarkdown: renderStageStepSummary({
        stageId: "bugbot-triage",
        status: "pass",
        summary: `Triaged ${summary.decisions.length} unresolved thread(s)`,
        metrics: {
          autoResolve: summary.autoResolveIds.length,
          fixRequired: summary.fixRequiredIds.length,
          escalateHuman: summary.escalateHumanIds.length,
          invariantProtected: summary.invariantProtectedCount,
        },
      }),
    };
  }

  if (command === "evaluate-conwip") {
    const payload = readPayload(payloadFile);
    const plan = evaluateConwipReplenishment(/** @type {any} */ (payload));
    return {
      outputs: {
        "result-json": JSON.stringify(plan),
        "conwip-state": plan.state,
        "conwip-should-replenish": String(plan.shouldReplenish),
        "conwip-target-batch": String(plan.targetBatchSize),
      },
      summaryMarkdown: renderStageStepSummary({
        stageId: "conwip-replenishment",
        status: plan.enabled ? "pass" : "skip",
        summary: !plan.enabled
          ? "CONWIP auto-replenishment gated off until Wave 3.0 T25 gate"
          : plan.shouldReplenish
            ? `Ready queue (${plan.readyCount}) below low-water (${plan.lowWater}); target batch ${plan.targetBatchSize}`
            : `Ready queue (${plan.readyCount}) within band (${plan.state})`,
        metrics: {
          enabled: plan.enabled,
          readyCount: plan.readyCount,
          lowWater: plan.lowWater,
          highWater: plan.highWater,
          targetBatchSize: plan.targetBatchSize,
        },
      }),
    };
  }

  if (command === "aggregate-findings") {
    const payload = readPayload(payloadFile);
    const scopeFiles =
      payload.scopeFiles && typeof payload.scopeFiles === "object"
        ? /** @type {Record<string, string>} */ (payload.scopeFiles)
        : {};
    const scopeMemoryPaths = Array.isArray(payload.scopeMemoryPaths)
      ? payload.scopeMemoryPaths.filter((p) => typeof p === "string")
      : undefined;
    const scopeEntries = parseScopeKnowledgeBase(scopeFiles, scopeMemoryPaths);
    const result = aggregateBufferedFindings({
      findings: /** @type {any} */ (payload.findings ?? []),
      ...(typeof payload.threshold === "number"
        ? { threshold: payload.threshold }
        : {}),
      scopeEntries,
    });
    return {
      outputs: {
        "result-json": JSON.stringify(result),
      },
      summaryMarkdown: renderStageStepSummary({
        stageId: "findings-buffer",
        status: "pass",
        summary: `Aggregated ${result.totalInputCount} finding(s) into ${result.proposals.length} root-cause proposal(s) (${result.suppressedOutOfScopeIds.length} suppressed via scope KB)`,
        metrics: {
          totalFindings: result.totalInputCount,
          rootCauseProposals: result.proposals.length,
          bufferedGroups: result.bufferedGroups.length,
          suppressedOutOfScope: result.suppressedOutOfScopeIds.length,
        },
      }),
    };
  }

  if (command === "derive-trace-context") {
    const payload = payloadFile ? readPayload(payloadFile) : {};
    const ctx = deriveTraceContext({
      parentTraceparent:
        typeof payload.parentTraceparent === "string"
          ? payload.parentTraceparent
          : process.env.FACTORY_TRACEPARENT || "",
      runId:
        typeof payload.runId === "string" || typeof payload.runId === "number"
          ? payload.runId
          : process.env.GITHUB_RUN_ID || "1",
      runAttempt:
        typeof payload.runAttempt === "string" ||
        typeof payload.runAttempt === "number"
          ? payload.runAttempt
          : process.env.GITHUB_RUN_ATTEMPT || "1",
      job:
        typeof payload.job === "string"
          ? payload.job
          : process.env.GITHUB_JOB || "",
      lane: typeof payload.lane === "string" ? payload.lane : stage,
      stage: typeof payload.stage === "string" ? payload.stage : stage,
      entityKind:
        typeof payload.entityKind === "string"
          ? payload.entityKind
          : process.env.FACTORY_ENTITY_KIND || "",
      entityId:
        typeof payload.entityId === "string" ||
        typeof payload.entityId === "number"
          ? payload.entityId
          : process.env.FACTORY_ENTITY_ID || "",
      credentialSecretName:
        typeof payload.credentialSecretName === "string"
          ? payload.credentialSecretName
          : "",
    });
    return {
      outputs: {
        "result-json": JSON.stringify(ctx),
        traceparent: ctx.traceparent,
        "trace-id": ctx.traceId,
        "span-id": ctx.spanId,
        "parent-span-id": ctx.parentSpanId ?? "",
      },
      summaryMarkdown: "",
    };
  }

  if (command === "render-summary") {
    const payload = readPayload(payloadFile);
    const report = assertSoundStageReport(/** @type {any} */ (payload), {
      requireRunProvenErrors: Boolean(payload.requireRunProvenErrors),
    });
    const markdown = renderStageStepSummary(report);
    return {
      outputs: { "result-json": JSON.stringify(report) },
      summaryMarkdown: markdown,
    };
  }

  if (command === "evaluate-checks") {
    const payload = readPayload(payloadFile);
    const evaluated = evaluateChecksOutcome({
      configPath:
        typeof payload.configPath === "string" && payload.configPath !== ""
          ? payload.configPath
          : ".factory.json",
      outcomes:
        payload.outcomes &&
        typeof payload.outcomes === "object" &&
        !Array.isArray(payload.outcomes)
          ? /** @type {Record<string, string | undefined>} */ (payload.outcomes)
          : {},
    });
    return {
      outputs: {
        "result-json": JSON.stringify(evaluated),
        outcome: evaluated.outcome,
      },
      summaryMarkdown: evaluated.summaryMarkdown,
    };
  }

  if (command === "render-verdict-comment") {
    const payload = readPayload(payloadFile);
    const body = renderPrVerdictComment(/** @type {any} */ (payload));
    if (
      typeof payload.outputFile === "string" &&
      payload.outputFile.trim() !== ""
    ) {
      mkdirSync(path.dirname(payload.outputFile), { recursive: true });
      writeFileSync(payload.outputFile, body, "utf8");
    }
    return {
      outputs: {
        "result-json": JSON.stringify({ length: body.length }),
        "comment-body": body,
      },
      summaryMarkdown: "",
    };
  }

  if (command === "render-unblock-comment") {
    const payload = readPayload(payloadFile);
    const body = renderUnblockStickyComment(/** @type {any} */ (payload));
    if (
      typeof payload.outputFile === "string" &&
      payload.outputFile.trim() !== ""
    ) {
      mkdirSync(path.dirname(payload.outputFile), { recursive: true });
      writeFileSync(payload.outputFile, body, "utf8");
    }
    return {
      outputs: {
        "result-json": JSON.stringify({ length: body.length }),
        "comment-body": body,
      },
      summaryMarkdown: "",
    };
  }

  if (command === "select-diff-paths") {
    const payload = readPayload(payloadFile);
    const rawText =
      payload.rawFile && existsSync(String(payload.rawFile))
        ? readFileSync(String(payload.rawFile), "utf8")
        : "";
    const numstatText =
      payload.numstatFile && existsSync(String(payload.numstatFile))
        ? readFileSync(String(payload.numstatFile), "utf8")
        : "";
    const merged = mergeRawAndNumstat(
      parseGitDiffRaw(rawText),
      parseGitDiffNumstat(numstatText),
    );
    const selection = selectPathsForPatchFetch(merged);
    if (payload.pathsOutputFile) {
      const outPath = String(payload.pathsOutputFile);
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileSync(
        outPath,
        selection.pathsToFetch.length > 0
          ? `${selection.pathsToFetch.join("\0")}\0`
          : "",
        "utf8",
      );
    }
    return {
      outputs: {
        "result-json": JSON.stringify({
          totalFiles: merged.length,
          pathsToFetchCount: selection.pathsToFetch.length,
          preclassifiedTier3: selection.preclassifiedTier3,
        }),
      },
      summaryMarkdown: "",
    };
  }

  if (command === "partition-pr-diff") {
    const payload = readPayload(payloadFile);
    const rawText =
      payload.rawFile && existsSync(String(payload.rawFile))
        ? readFileSync(String(payload.rawFile), "utf8")
        : "";
    const numstatText =
      payload.numstatFile && existsSync(String(payload.numstatFile))
        ? readFileSync(String(payload.numstatFile), "utf8")
        : "";
    const patchText =
      payload.patchFile && existsSync(String(payload.patchFile))
        ? readFileSync(String(payload.patchFile), "utf8")
        : "";
    const merged = mergeRawAndNumstat(
      parseGitDiffRaw(rawText),
      parseGitDiffNumstat(numstatText),
    );
    const patchesByPath = splitUnifiedDiffByFile(patchText);
    const prNumber = Number(payload.prNumber ?? 0);
    const headSha = String(payload.headSha ?? "");
    const baseRef = String(payload.baseRef ?? "main");
    const mergeBase = String(payload.mergeBase ?? "");
    const title = String(payload.title ?? "");
    const body = String(payload.body ?? "");
    const commitsCount = Number(payload.commitsCount ?? 1);
    const commitsTruncated = Boolean(payload.commitsTruncated);
    const contextArtifactName = String(
      payload.contextArtifactName ?? `factory-pr-context-${prNumber}`,
    );
    const shardArtifactPrefix = String(
      payload.shardArtifactPrefix ?? `factory-pr-shard-${prNumber}`,
    );

    const { config } = loadWorkspaceConfig(workspaceDir, configPath);
    const codeConfiguredTurns = config.routing.stages["code-review"]?.maxTurns;
    const secConfiguredTurns =
      config.routing.stages["security-review"]?.maxTurns;

    const plan = partitionPrDiff({
      files: merged,
      patchesByPath,
      prNumber,
      headSha,
      baseRef,
      mergeBase,
      title,
      body,
      requireFullPatches: payload.requireFullPatches !== false,
    });

    const prContextPayload = {
      kind: "pr-pipeline",
      pr_number: prNumber,
      head_sha: headSha,
      base_ref: baseRef,
      merge_base: mergeBase,
      title,
      body,
      coverage_mode: plan.coverageMode,
      tier: plan.tier,
      shard_count: plan.shards.length,
      files: plan.riskInputFiles,
      deduped_summary: plan.dedupedSummary,
      files_truncated: false,
      commits_truncated: commitsTruncated,
    };

    const matrixShards = plan.shards.map((s) => ({
      id: s.id,
      shard_id: s.shardId,
      artifact:
        plan.tier === 1
          ? contextArtifactName
          : `${shardArtifactPrefix}-${s.id}`,
      max_turns: String(s.maxTurns),
      code_max_turns: String(codeConfiguredTurns ?? s.maxTurns),
      sec_max_turns: String(secConfiguredTurns ?? s.maxTurns),
    }));

    const partitionSummary = {
      schema_version: 1,
      pr_number: prNumber,
      head_sha: headSha,
      tier: plan.tier,
      coverage_mode: plan.coverageMode,
      shard_count: plan.shards.length,
      deduped_summary: plan.dedupedSummary,
      shards: plan.shards.map((s) => ({
        id: s.id,
        shardId: s.shardId,
        shardMode: s.shardMode,
        diffFile: s.diffFile,
        byteLength: s.byteLength,
        fileCount: s.fileCount,
        requiredFilesReviewed: s.requiredFilesReviewed,
      })),
    };

    if (payload.riskInputOutFile) {
      const p = String(payload.riskInputOutFile);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(
        p,
        JSON.stringify({
          files: plan.riskInputFiles,
          commitsCount,
          filesTruncated: false,
          commitsTruncated,
        }),
        "utf8",
      );
    }
    if (payload.contextOutDir) {
      const ctxDir = String(payload.contextOutDir);
      mkdirSync(ctxDir, { recursive: true });
      writeFileSync(
        path.join(ctxDir, "pr-context.json"),
        JSON.stringify(prContextPayload, null, 2),
        "utf8",
      );
      writeFileSync(
        path.join(ctxDir, "partition-summary.json"),
        JSON.stringify(partitionSummary, null, 2),
        "utf8",
      );
      if (plan.tier === 1 && plan.shards[0]) {
        writeFileSync(
          path.join(ctxDir, "pr.diff"),
          plan.shards[0].diffText,
          "utf8",
        );
        writeFileSync(
          path.join(ctxDir, "manifest.json"),
          JSON.stringify(plan.shards[0].manifest, null, 2),
          "utf8",
        );
      }
    }

    /** @type {Record<string, string>} */
    const shardDirOutputs = {};
    for (let i = 1; i <= MAX_SHARDS; i += 1) {
      shardDirOutputs[`shard-${String(i).padStart(2, "0")}-dir`] = "";
    }
    if (plan.tier >= 2 && payload.shardsOutDir) {
      const shardsBase = String(payload.shardsOutDir);
      for (const s of plan.shards) {
        const sDir = path.join(shardsBase, s.id);
        mkdirSync(sDir, { recursive: true });
        writeFileSync(path.join(sDir, s.diffFile), s.diffText, "utf8");
        writeFileSync(
          path.join(sDir, "manifest.json"),
          JSON.stringify(s.manifest, null, 2),
          "utf8",
        );
        writeFileSync(
          path.join(sDir, "pr-context.json"),
          JSON.stringify(prContextPayload, null, 2),
          "utf8",
        );
        shardDirOutputs[`shard-${s.id}-dir`] = sDir;
      }
    }

    return {
      outputs: {
        "result-json": JSON.stringify(plan.summary),
        "shard-count": String(plan.shards.length),
        "coverage-mode": plan.coverageMode,
        "shard-matrix": JSON.stringify({ shard: matrixShards }),
        ...shardDirOutputs,
      },
      summaryMarkdown: renderStageStepSummary({
        stageId: "diff-partition",
        status: "pass",
        summary: `Partitioned ${plan.summary.reviewableFiles} reviewable file(s) (${plan.summary.totalFiles} total) into ${plan.shards.length} shard(s) [tier=${plan.tier}, coverage=${plan.coverageMode}]`,
        metrics: {
          tier: plan.tier,
          coverageMode: plan.coverageMode,
          shards: plan.shards.length,
          reviewableBytes: plan.summary.totalReviewableBytes,
        },
      }),
    };
  }

  if (command === "reduce-pr-verdicts") {
    const payload = readPayload(payloadFile);
    const partitionSummary =
      payload.partitionSummaryFile &&
      existsSync(String(payload.partitionSummaryFile))
        ? JSON.parse(readFileSync(String(payload.partitionSummaryFile), "utf8"))
        : { shards: [], coverage_mode: "full" };
    const outputsDir = String(payload.structuredOutputsDir ?? "");
    const runAttempt = String(payload.runAttempt ?? "1");
    const shards = Array.isArray(partitionSummary.shards)
      ? partitionSummary.shards
      : [];

    const outputFiles =
      outputsDir && existsSync(outputsDir) ? readdirSync(outputsDir) : [];
    const maxAttempt =
      Number.parseInt(runAttempt, 10) || Number.MAX_SAFE_INTEGER;
    const legPriority = /** @type {Record<string, number>} */ ({
      fallback: 3,
      subscription: 2,
      "api-key": 1,
    });

    /** @param {string} lane @param {string} id */
    const pickWinningShardLeg = (lane, id) => {
      const escapedLane = lane.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const escapedId = String(id).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const pattern = new RegExp(
        `^factory-structured-output-${escapedLane}-s${escapedId}-(fallback|subscription|api-key)-(\\d+)\\.json$`,
        "u",
      );
      const matches = [];
      for (const file of outputFiles) {
        const m = pattern.exec(file);
        if (!m) continue;
        const attempt = Number.parseInt(m[2] ?? "0", 10);
        if (attempt > maxAttempt) continue;
        const leg = m[1] ?? "api-key";
        matches.push({ file, leg, attempt, prio: legPriority[leg] ?? 0 });
      }
      matches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
      for (const match of matches) {
        try {
          return {
            leg: match.leg,
            data: JSON.parse(
              readFileSync(path.join(outputsDir, match.file), "utf8"),
            ),
          };
        } catch {}
      }
      return null;
    };

    /** @type {Record<string, { leg: string; data: any } | null>} */
    const codeVerdictsByShard = {};
    /** @type {Record<string, { leg: string; data: any } | null>} */
    const securityVerdictsByShard = {};
    for (const s of shards) {
      codeVerdictsByShard[s.shardId] = pickWinningShardLeg("code-review", s.id);
      securityVerdictsByShard[s.shardId] = pickWinningShardLeg(
        "security-review",
        s.id,
      );
    }

    let specArtifactData = null;
    const specLegPriority = /** @type {Record<string, number>} */ ({
      "spec-verify-fallback": 3,
      "spec-verify-subscription": 2,
      "spec-verify": 1,
    });
    const specMatches = [];
    for (const file of outputFiles) {
      const m =
        /^factory-structured-output-spec-verify-(spec-verify-fallback|spec-verify-subscription|spec-verify)-(\d+)\.json$/u.exec(
          file,
        );
      if (!m) continue;
      const attempt = Number.parseInt(m[2] ?? "0", 10);
      if (attempt > maxAttempt) continue;
      const specLeg = m[1] ?? "spec-verify";
      specMatches.push({
        file,
        attempt,
        prio: specLegPriority[specLeg] ?? 0,
      });
    }
    specMatches.sort((a, b) => b.attempt - a.attempt || b.prio - a.prio);
    for (const match of specMatches) {
      try {
        specArtifactData = JSON.parse(
          readFileSync(path.join(outputsDir, match.file), "utf8"),
        );
        break;
      } catch {
        specArtifactData = null;
      }
    }

    const reduced = reducePrPipelineVerdicts({
      headSha: String(payload.headSha ?? ""),
      ctxResult: String(payload.ctxResult ?? ""),
      stage: String(payload.stage ?? "all"),
      runCodeReview: Boolean(payload.runCodeReview),
      runSecurityReview: Boolean(payload.runSecurityReview),
      runSpecVerify: Boolean(payload.runSpecVerify),
      specEnabled: Boolean(payload.specEnabled),
      specSkip: Boolean(payload.specSkip),
      shards,
      expectedCoverageMode: partitionSummary.coverage_mode || "full",
      codeVerdictsByShard,
      securityVerdictsByShard,
      specResult: String(payload.specResult ?? "skipped"),
      specArtifactData,
      dependabotTier: String(payload.dependabotTier ?? "not-dependabot"),
    });

    return {
      outputs: {
        "result-json": JSON.stringify(reduced),
      },
      summaryMarkdown: "",
    };
  }

  if (command === "evaluate-auto-merge") {
    const payload = readPayload(payloadFile);
    const decision = evaluateAutoMergeEligibility({
      mergeEnabled: Boolean(payload.mergeEnabled),
      pipelineOutcome: String(payload.pipelineOutcome ?? ""),
      verifyHold: Boolean(payload.verifyHold),
      headSha: String(payload.headSha ?? ""),
      ...(payload.pr !== undefined
        ? { pr: /** @type {any} */ (payload.pr) }
        : {}),
      ...(payload.pullRequest !== undefined
        ? { pullRequest: /** @type {any} */ (payload.pullRequest) }
        : {}),
    });
    const hasMutationStep =
      decision.shouldEnable ||
      decision.shouldDisable ||
      decision.shouldDequeue ||
      decision.shouldEnqueue ||
      decision.shouldMerge;
    return {
      outputs: {
        "result-json": JSON.stringify(decision),
        "auto-merge-status": decision.status,
        "should-enable": String(decision.shouldEnable),
        "should-disable": String(decision.shouldDisable),
        "should-dequeue": String(decision.shouldDequeue),
        "should-enqueue": String(decision.shouldEnqueue),
        "should-merge": String(decision.shouldMerge),
        "auto-merge-reason": decision.reason,
        "mutation-input-json": decision.mutation
          ? JSON.stringify(decision.mutation.variables)
          : "",
      },
      summaryMarkdown: hasMutationStep
        ? ""
        : renderStageStepSummary({
            stageId: "auto-merge",
            status: "skip",
            summary: `${decision.status}: ${decision.reason}`,
            metrics: {
              status: decision.status,
              unresolvedThreads: decision.unresolvedThreadCount,
              matchedHoldLabels: decision.matchedHoldLabels.join(",") || "none",
            },
          }),
    };
  }

  if (command === "evaluate-unblock") {
    const payload = readPayload(payloadFile);
    const decision = evaluateUnblockEligibility({
      unblockEnabled: Boolean(payload.unblockEnabled),
      ...(typeof payload.maxRounds === "number"
        ? { maxRounds: payload.maxRounds }
        : {}),
      headSha: String(payload.headSha ?? ""),
      prState: String(payload.prState ?? ""),
      isDraft: Boolean(payload.isDraft),
      isFork: Boolean(payload.isFork),
      isCrossRepository: Boolean(payload.isCrossRepository),
      headRepoFullName: String(payload.headRepoFullName ?? ""),
      baseRepoFullName: String(payload.baseRepoFullName ?? ""),
      labels: Array.isArray(payload.labels) ? payload.labels : [],
      labelsTruncated: Boolean(payload.labelsTruncated),
      ciStatusFailed: Boolean(payload.ciStatusFailed),
      pipelineOutcome: String(payload.pipelineOutcome ?? ""),
      unresolvedThreadCount:
        typeof payload.unresolvedThreadCount === "number"
          ? payload.unresolvedThreadCount
          : 0,
      ...(typeof payload.priorUnblockRounds === "number"
        ? { priorUnblockRounds: payload.priorUnblockRounds }
        : {}),
      ...(Array.isArray(payload.attemptedHeadShas)
        ? { attemptedHeadShas: payload.attemptedHeadShas }
        : {}),
      comments: Array.isArray(payload.comments) ? payload.comments : [],
    });
    const unblockPrompt = decision.eligible
      ? buildUnblockPrompt({
          prNumber: /** @type {string | number} */ (payload.prNumber ?? ""),
          headSha: String(payload.headSha ?? ""),
          baseRef: String(payload.baseRef ?? ""),
          headRef: String(payload.headRef ?? ""),
          round: decision.nextRound,
          maxRounds: decision.maxRounds,
          failingChecks: Array.isArray(payload.failingChecks)
            ? payload.failingChecks
            : [],
          reviewFindings: Array.isArray(payload.reviewFindings)
            ? payload.reviewFindings
            : [],
          unresolvedThreads: Array.isArray(payload.unresolvedThreads)
            ? payload.unresolvedThreads
            : [],
        })
      : "";
    return {
      outputs: {
        "result-json": JSON.stringify({ ...decision, prompt: unblockPrompt }),
        "unblock-status": decision.status,
        "unblock-eligible": String(decision.eligible),
        "unblock-should-escalate": String(decision.shouldEscalate),
        "unblock-round": String(decision.nextRound),
        "unblock-max-rounds": String(decision.maxRounds),
        "unblock-reason": decision.reason,
        "unblock-marker": decision.marker,
        "unblock-prompt": unblockPrompt,
      },
      summaryMarkdown: decision.eligible
        ? ""
        : renderStageStepSummary({
            stageId: "unblock",
            status: decision.shouldEscalate ? "hold" : "skip",
            summary: `${decision.status}: ${decision.reason}`,
            metrics: {
              status: decision.status,
              rounds: `${decision.priorRounds}/${decision.maxRounds}`,
              matchedHoldLabels: decision.matchedHoldLabels.join(",") || "none",
            },
          }),
    };
  }

  if (command === "classify-dependabot-tier") {
    const payload = readPayload(payloadFile);
    const { config } = loadWorkspaceConfig(workspaceDir, configPath);
    let policy = payload.policy;
    let policyError =
      typeof payload.policyError === "string" ? payload.policyError : "";
    if (
      !policyError &&
      policy === undefined &&
      typeof payload.policyFile === "string" &&
      payload.policyFile !== ""
    ) {
      try {
        policy = JSON.parse(readFileSync(payload.policyFile, "utf8"));
      } catch (error) {
        policyError = error instanceof Error ? error.message : String(error);
      }
    }
    const rawOverrides =
      payload.overrides &&
      typeof payload.overrides === "object" &&
      !Array.isArray(payload.overrides)
        ? /** @type {Record<string, unknown>} */ (payload.overrides)
        : {};
    const mergedOverrides = {
      autoTierEnabled:
        typeof rawOverrides.autoTierEnabled === "boolean"
          ? rawOverrides.autoTierEnabled
          : config.dependabot.autoTierEnabled,
      reviewOnlyDependencies: [
        ...config.dependabot.reviewOnlyDependencies,
        ...(Array.isArray(rawOverrides.reviewOnlyDependencies)
          ? rawOverrides.reviewOnlyDependencies.filter(
              (v) => typeof v === "string" && v !== "",
            )
          : []),
      ],
      protectedPathPrefixes: [
        ...config.dependabot.protectedPathPrefixes,
        ...(Array.isArray(rawOverrides.protectedPathPrefixes)
          ? rawOverrides.protectedPathPrefixes.filter(
              (v) => typeof v === "string" && v !== "",
            )
          : []),
      ],
    };
    let files = Array.isArray(payload.files) ? payload.files : [];
    let filesTruncated = Boolean(payload.filesTruncated);
    if (
      files.length === 0 &&
      typeof payload.rawFile === "string" &&
      payload.rawFile !== "" &&
      existsSync(payload.rawFile)
    ) {
      const rawEntries = parseGitDiffRaw(readFileSync(payload.rawFile, "utf8"));
      files = rawEntries.map((entry) => ({
        filename: entry.path,
        previousFilename: entry.oldPath ?? "",
      }));
      filesTruncated = false;
    }
    const decision = classifyDependabotPr({
      repository: String(payload.repository ?? ""),
      pr: /** @type {any} */ (payload.pr ?? {}),
      commits: Array.isArray(payload.commits) ? payload.commits : [],
      commitsTruncated: Boolean(payload.commitsTruncated),
      files,
      filesTruncated,
      policy,
      ...(policyError ? { policyError } : {}),
      overrides: mergedOverrides,
      ...(typeof payload.dependabotLogin === "string" && payload.dependabotLogin
        ? { dependabotLogin: payload.dependabotLogin }
        : {}),
      ...(typeof payload.expectedDependabotId === "number"
        ? { expectedDependabotId: payload.expectedDependabotId }
        : {}),
      ...(typeof payload.expectedWebFlowId === "number"
        ? { expectedWebFlowId: payload.expectedWebFlowId }
        : {}),
    });
    return {
      outputs: {
        "result-json": JSON.stringify(decision),
        "dependabot-tier": decision.tier,
        "dependabot-skip-ai-review": String(decision.skipAiReview),
        "dependabot-reasons": decision.reasons.join(","),
      },
      summaryMarkdown: "",
    };
  }

  if (command === "resolve-adapter") {
    const payload = payloadFile ? readPayload(payloadFile) : {};
    const config = allowWorkspaceOverride
      ? loadWorkspaceConfig(workspaceDir, configPath).config
      : DEFAULT_FACTORY_CONFIG;
    const stageKey =
      typeof payload.stage === "string" && payload.stage !== ""
        ? payload.stage
        : stage;
    const overrideAdapter =
      typeof payload.adapter === "string" && payload.adapter.trim() !== ""
        ? payload.adapter.trim()
        : "";
    let overrideCommand;
    if (
      typeof payload.adapterCommand === "string" &&
      payload.adapterCommand.trim() !== ""
    ) {
      const parsedCmd = JSON.parse(payload.adapterCommand);
      if (
        !Array.isArray(parsedCmd) ||
        parsedCmd.length === 0 ||
        parsedCmd.some((p) => typeof p !== "string" || p.trim() === "")
      ) {
        throw new Error(
          "adapter-command must be a JSON array of non-empty strings",
        );
      }
      overrideCommand = parsedCmd;
    } else if (
      Array.isArray(payload.adapterCommand) &&
      payload.adapterCommand.length > 0
    ) {
      overrideCommand = payload.adapterCommand;
    }

    let resolved;
    if (overrideAdapter) {
      if (!SUPPORTED_PROVIDERS.includes(/** @type {any} */ (overrideAdapter))) {
        throw new Error(
          `unsupported adapter "${overrideAdapter}"; supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
        );
      }
      const fallbackStageCmd = allowWorkspaceOverride
        ? config.routing.stages[stageKey]?.command
        : undefined;
      const effectiveCommand = overrideCommand ?? fallbackStageCmd;
      if (
        overrideAdapter === "custom-command" &&
        (!effectiveCommand || effectiveCommand.length === 0)
      ) {
        throw new Error(
          'custom-command adapter requires a non-empty "adapter-command" JSON array',
        );
      }
      resolved = {
        providerId: /** @type {any} */ (overrideAdapter),
        credentialEnvVar:
          PROVIDER_CREDENTIAL_ENV[/** @type {any} */ (overrideAdapter)],
        ...(effectiveCommand ? { command: effectiveCommand } : {}),
      };
    } else {
      resolved = resolveStageAdapterConfig(config, stageKey);
      if (overrideCommand) {
        resolved = { ...resolved, command: overrideCommand };
      }
    }

    if (
      !allowWorkspaceOverride &&
      resolved.providerId === "custom-command" &&
      resolved.command
    ) {
      assertTrustedCustomCommandBinary(resolved.command, workspaceDir);
    }

    return {
      outputs: {
        "result-json": JSON.stringify(resolved),
        adapter: String(resolved.providerId),
        "adapter-command": resolved.command
          ? JSON.stringify(resolved.command)
          : "",
        "adapter-credential-env": String(resolved.credentialEnvVar),
      },
      summaryMarkdown: "",
    };
  }

  if (command === "plan-stage-dag") {
    const payload = payloadFile ? readPayload(payloadFile) : {};
    const { config } = loadWorkspaceConfig(workspaceDir, configPath);
    const enabledStages = Array.isArray(payload.enabledStages)
      ? payload.enabledStages.filter((s) => typeof s === "string" && s !== "")
      : Object.entries(config.stages)
          .filter(([, toggle]) => toggle.enabled)
          .map(([name]) => name);
    const executionMode =
      payload.executionMode === "sync" || payload.executionMode === "parallel"
        ? payload.executionMode
        : config.pipeline.executionMode;
    const stageOrder = Array.isArray(payload.stageOrder)
      ? payload.stageOrder.filter((s) => typeof s === "string")
      : config.pipeline.stageOrder;
    const plan = planStageExecution({
      executionMode,
      stageOrder,
      enabledStages,
    });
    return {
      outputs: {
        "result-json": JSON.stringify(plan),
        "pipeline-execution-mode": plan.executionMode,
        "pipeline-stage-order": JSON.stringify(plan.orderedStages),
        "pipeline-waves": JSON.stringify(plan.waves),
      },
      summaryMarkdown: "",
    };
  }

  if (command === "evaluate-simplify-cadence") {
    const payload = payloadFile ? readPayload(payloadFile) : {};
    const { config } = loadWorkspaceConfig(workspaceDir, configPath);
    const trigger =
      payload.trigger === "pre-review" ||
      payload.trigger === "post-merge-count" ||
      payload.trigger === "post-merge-interval"
        ? payload.trigger
        : config.conveyor.simplify.trigger;
    const everyMerges =
      typeof payload.everyMerges === "number"
        ? payload.everyMerges
        : config.conveyor.simplify.everyMerges;
    const intervalHours =
      typeof payload.intervalHours === "number"
        ? payload.intervalHours
        : config.conveyor.simplify.intervalHours;
    const decision = evaluateSimplifyCadence({
      trigger,
      everyMerges,
      intervalHours,
      mergesSinceSweep: Number(payload.mergesSinceSweep ?? 0),
      ...(typeof payload.lastSweepTimestampIso === "string"
        ? { lastSweepTimestampIso: payload.lastSweepTimestampIso }
        : {}),
      ...(typeof payload.nowIso === "string" ? { nowIso: payload.nowIso } : {}),
      hasOpenSweepPr: Boolean(payload.hasOpenSweepPr),
    });
    return {
      outputs: {
        "result-json": JSON.stringify(decision),
        "simplify-should-run": String(decision.shouldRunPostMerge),
        "simplify-pre-review": String(decision.preReviewEnabled),
        "simplify-trigger": decision.trigger,
        "simplify-reason": decision.reason,
      },
      summaryMarkdown: "",
    };
  }

  throw new Error(`unknown run-factory-core command: ${command}`);
}

/**
 * Execute an async `run-factory-core` subcommand (`emit-telemetry` or `invoke-agent-adapter`)
 * or delegate to `executeCommand`.
 * @param {Parameters<typeof executeCommand>[0] & { readonly runProcess?: import("../../../packages/factory-core/src/shared/types.js").ProcessRunner }} params
 */
export async function executeCommandAsync(params) {
  if (params.command === "invoke-agent-adapter") {
    const payload = readPayload(params.payloadFile ?? "");
    const providerId =
      /** @type {import("../../../packages/factory-core/src/shared/types.js").AgentProviderId} */ (
        String(payload.providerId ?? "claude")
      );
    const command = Array.isArray(payload.command)
      ? payload.command.filter((p) => typeof p === "string" && p.trim() !== "")
      : undefined;
    if (
      providerId === "custom-command" &&
      command &&
      command.length > 0 &&
      (payload.trustedPromptsOnly === true ||
        params.allowWorkspaceOverride === false)
    ) {
      assertTrustedCustomCommandBinary(command, params.workspaceDir);
    }
    const adapter = resolveAgentAdapter({
      providerId,
      ...(command && command.length > 0 ? { command } : {}),
      ...(typeof payload.binary === "string" && payload.binary !== ""
        ? { binary: payload.binary }
        : {}),
      ...(params.runProcess !== undefined
        ? { runProcess: params.runProcess }
        : {}),
    });

    const credentialEnvVar =
      typeof payload.credentialEnvVar === "string" &&
      payload.credentialEnvVar !== ""
        ? payload.credentialEnvVar
        : PROVIDER_CREDENTIAL_ENV[providerId];
    const secretName =
      typeof payload.secretName === "string" && payload.secretName !== ""
        ? payload.secretName
        : credentialEnvVar;
    const credentialValue =
      providerId === "codex"
        ? (process.env.FACTORY_OPENAI_CREDENTIAL ??
          process.env.FACTORY_AGENT_CREDENTIAL ??
          "")
        : providerId === "gemini"
          ? (process.env.FACTORY_GEMINI_CREDENTIAL ??
            process.env.FACTORY_AGENT_CREDENTIAL ??
            "")
          : providerId === "custom-command"
            ? (process.env.FACTORY_CUSTOM_CREDENTIAL ??
              process.env.FACTORY_AGENT_CREDENTIAL ??
              "")
            : (process.env.FACTORY_CLAUDE_CREDENTIAL ??
              process.env.FACTORY_AGENT_CREDENTIAL ??
              "");

    const model =
      typeof payload.model === "string" && payload.model.trim() !== ""
        ? payload.model.trim()
        : "";
    if (providerId !== "custom-command" && credentialValue.trim() === "") {
      return {
        outputs: {
          "result-json": JSON.stringify({
            ok: false,
            providerId,
            code: "auth",
            message: `missing required credential ${credentialEnvVar} for ${providerId} adapter`,
          }),
          outcome: "failure",
          "lane-class": "auth",
          handoff: "false",
          "handoff-reason": "",
          "lane-turns": "0",
          "lane-models": model,
          credential: secretName,
          "execution-file": "",
          "execution-file-clean": "false",
          "structured-output-file": "",
        },
        summaryMarkdown: "",
      };
    }

    const maxTurns = Number(payload.maxTurns ?? 25);
    const workingDir = String(payload.workingDir ?? params.workspaceDir);
    const allowedTools = Array.isArray(payload.allowedTools)
      ? payload.allowedTools.filter((t) => typeof t === "string" && t !== "")
      : [];
    const disallowedTools = Array.isArray(payload.disallowedTools)
      ? payload.disallowedTools.filter((t) => typeof t === "string" && t !== "")
      : [];
    const permissionMode =
      typeof payload.permissionMode === "string" &&
      payload.permissionMode !== ""
        ? payload.permissionMode
        : undefined;
    const sandboxMode =
      payload.sandboxMode === "external" ? "external" : "bwrap";
    const traceparent =
      typeof payload.traceparent === "string" && payload.traceparent !== ""
        ? payload.traceparent
        : `00-${"0".repeat(32)}-${"1".repeat(16)}-01`;

    const res = await adapter.invoke({
      promptPath: String(payload.promptPath ?? ""),
      ...(typeof payload.jsonSchemaPath === "string" &&
      payload.jsonSchemaPath !== ""
        ? { jsonSchemaPath: payload.jsonSchemaPath }
        : {}),
      workingDir,
      model,
      ...(payload.effort === "low" ||
      payload.effort === "medium" ||
      payload.effort === "high" ||
      payload.effort === "max"
        ? { effort: payload.effort }
        : {}),
      maxTurns: Number.isFinite(maxTurns) && maxTurns >= 1 ? maxTurns : 25,
      allowedTools,
      ...(disallowedTools.length > 0 ? { disallowedTools } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      sandbox: {
        workspaceDir: workingDir,
        allowNetworkHosts: [],
        readOnlyPaths: [],
        mode: sandboxMode,
      },
      traceparent,
      credential: {
        envVar: credentialEnvVar,
        secretName,
        value: credentialValue,
      },
    });

    if (res.ok) {
      return {
        outputs: {
          "result-json": JSON.stringify({
            ok: true,
            providerId,
            turnsUsed: res.value.turnsUsed,
            usage: res.value.usage,
            transcriptPath: res.value.transcriptPath,
            structuredOutputPath: res.value.structuredOutputPath ?? "",
          }),
          outcome: "success",
          "lane-class": "",
          handoff: "false",
          "handoff-reason": "",
          "lane-turns": String(res.value.turnsUsed),
          "lane-models": model,
          credential: secretName,
          "execution-file": res.value.transcriptPath,
          "execution-file-clean": "true",
          "structured-output-file": res.value.structuredOutputPath ?? "",
        },
        summaryMarkdown: "",
      };
    }

    const handoffReason =
      res.error.code === "credit-stop"
        ? "credit-stop"
        : res.error.code === "rate-limit"
          ? "limit-stop"
          : res.error.code === "auth"
            ? "auth"
            : "";
    const shouldHandoff =
      Boolean(payload.fallbackReady) && handoffReason !== "";
    return {
      outputs: {
        "result-json": JSON.stringify({
          ok: false,
          providerId,
          code: res.error.code,
          message: res.error.message,
        }),
        outcome: "failure",
        "lane-class": res.error.code,
        handoff: String(shouldHandoff),
        "handoff-reason": handoffReason,
        "lane-turns": "0",
        "lane-models": model,
        credential: secretName,
        "execution-file": "",
        "execution-file-clean": "false",
        "structured-output-file": "",
      },
      summaryMarkdown: "",
    };
  }

  if (params.command !== "emit-telemetry") {
    return executeCommand(params);
  }
  const payload = params.payloadFile ? readPayload(params.payloadFile) : {};
  const stage =
    typeof payload.stage === "string" && payload.stage !== ""
      ? payload.stage
      : (params.stage ?? "factory");
  const lane =
    typeof payload.lane === "string" && payload.lane !== ""
      ? payload.lane
      : stage;
  const runId =
    typeof payload.runId === "string" || typeof payload.runId === "number"
      ? payload.runId
      : process.env.GITHUB_RUN_ID || "1";
  const runAttempt =
    typeof payload.runAttempt === "string" ||
    typeof payload.runAttempt === "number"
      ? payload.runAttempt
      : process.env.GITHUB_RUN_ATTEMPT || "1";
  const entityKind =
    typeof payload.entityKind === "string"
      ? payload.entityKind
      : process.env.FACTORY_ENTITY_KIND || "";
  const entityId =
    typeof payload.entityId === "string" || typeof payload.entityId === "number"
      ? payload.entityId
      : process.env.FACTORY_ENTITY_ID || "";
  const ctx = deriveTraceContext({
    parentTraceparent:
      typeof payload.parentTraceparent === "string"
        ? payload.parentTraceparent
        : process.env.FACTORY_TRACEPARENT || "",
    runId,
    runAttempt,
    job:
      typeof payload.job === "string"
        ? payload.job
        : process.env.GITHUB_JOB || "",
    lane,
    stage,
    entityKind,
    entityId,
    credentialSecretName:
      typeof payload.credentialSecretName === "string"
        ? payload.credentialSecretName
        : "",
  });

  const rawResult =
    typeof payload.taskResult === "string" ? payload.taskResult : "success";
  const taskResult =
    rawResult === "failure" ||
    rawResult === "skipped" ||
    rawResult === "cancelled"
      ? rawResult
      : "success";
  const nowMs = Date.now();
  const durationMs =
    typeof payload.durationMs === "number" && payload.durationMs >= 0
      ? payload.durationMs
      : 0;
  const endMs =
    typeof payload.endTimeMs === "number" ? payload.endTimeMs : nowMs;
  const startMs =
    typeof payload.startTimeMs === "number"
      ? payload.startTimeMs
      : Math.max(0, endMs - durationMs);
  const startNs = `${Math.trunc(startMs)}000000`;
  const endNs = `${Math.trunc(endMs)}000000`;

  const attrs = buildFactorySpanAttributes({
    pipelineName:
      typeof payload.pipelineName === "string"
        ? payload.pipelineName
        : "factory",
    taskName: typeof payload.taskName === "string" ? payload.taskName : lane,
    runId,
    taskResult,
    stage,
    ...(entityKind ? { entityKind } : {}),
    ...(entityId !== "" ? { entityId } : {}),
    ...(typeof payload.providerSystem === "string" && payload.providerSystem
      ? { providerSystem: payload.providerSystem }
      : {}),
    ...(typeof payload.model === "string" && payload.model
      ? { model: payload.model }
      : {}),
    ...(typeof payload.inputTokens === "number"
      ? { inputTokens: payload.inputTokens }
      : {}),
    ...(typeof payload.outputTokens === "number"
      ? { outputTokens: payload.outputTokens }
      : {}),
    ...(typeof payload.cacheReadTokens === "number"
      ? { cacheReadTokens: payload.cacheReadTokens }
      : {}),
  });
  const spanRecord = buildOtlpSpanRecord({
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    parentSpanId: ctx.parentSpanId,
    name: `factory.${stage}.${lane}`,
    startTimeUnixNano: startNs,
    endTimeUnixNano: endNs,
    status: taskResult === "failure" ? "error" : "ok",
    attributes: attrs,
  });

  const recordedAt = new Date(endMs).toISOString();
  const laneOutcome =
    taskResult === "skipped"
      ? "skip"
      : taskResult === "cancelled"
        ? "cancellation"
        : taskResult;
  const outcomeEvent = buildLaneOutcomeEvent({
    lane,
    stage,
    outcome: laneOutcome,
    failureClass:
      typeof payload.failureClass === "string" && payload.failureClass
        ? payload.failureClass
        : null,
    traceId: ctx.traceId,
    spanId: ctx.spanId,
    parentSpanId: ctx.parentSpanId,
    runId,
    runAttempt,
    entityKind: entityKind || null,
    entityId: entityId !== "" ? entityId : null,
    durationMs,
    turns: typeof payload.turns === "number" ? payload.turns : null,
    maxTurns: typeof payload.maxTurns === "number" ? payload.maxTurns : null,
    models: Array.isArray(payload.models)
      ? payload.models.filter((m) => typeof m === "string")
      : [],
    inputTokens:
      typeof payload.inputTokens === "number" ? payload.inputTokens : null,
    outputTokens:
      typeof payload.outputTokens === "number" ? payload.outputTokens : null,
    cacheReadTokens:
      typeof payload.cacheReadTokens === "number"
        ? payload.cacheReadTokens
        : null,
    costUsd: typeof payload.costUsd === "number" ? payload.costUsd : null,
    recordedAt,
  });

  const extraEvents = Array.isArray(payload.kpiEvents)
    ? payload.kpiEvents.filter(
        (e) => e !== null && typeof e === "object" && !Array.isArray(e),
      )
    : [];
  const rollup = computeKpiRollup([outcomeEvent, ...extraEvents], {
    generatedAt: recordedAt,
  });

  if (
    typeof payload.otelOutputFile === "string" &&
    payload.otelOutputFile !== ""
  ) {
    appendJsonlRecord(payload.otelOutputFile, spanRecord);
    appendJsonlRecord(payload.otelOutputFile, outcomeEvent);
  }
  if (
    typeof payload.rollupOutputFile === "string" &&
    payload.rollupOutputFile !== ""
  ) {
    appendJsonlRecord(
      payload.rollupOutputFile,
      JSON.parse(formatKpiRollupNdjson(rollup)),
    );
  }

  const exportResult = await exportOtlpPayload(spanRecord, {
    ...(typeof payload.otlpEndpoint === "string"
      ? { endpoint: payload.otlpEndpoint }
      : {}),
  });

  return {
    outputs: {
      "result-json": JSON.stringify({
        trace: ctx,
        span: spanRecord,
        laneOutcome: outcomeEvent,
        rollup,
        otlpExport: exportResult,
      }),
      traceparent: ctx.traceparent,
      "trace-id": ctx.traceId,
      "span-id": ctx.spanId,
      "parent-span-id": ctx.parentSpanId ?? "",
    },
    summaryMarkdown: renderKpiRollupMarkdown(rollup),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = await executeCommandAsync({
    command: process.env.FACTORY_COMMAND ?? "",
    workspaceDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    configPath: process.env.FACTORY_CONFIG_PATH || DEFAULT_CONFIG_PATH,
    stage: process.env.FACTORY_STAGE || "",
    promptFile: process.env.FACTORY_PROMPT_FILE || "",
    jsonSchemaFile: process.env.FACTORY_JSON_SCHEMA_FILE || "",
    allowWorkspaceOverride:
      process.env.FACTORY_ALLOW_WORKSPACE_OVERRIDE !== "false",
    payloadFile: process.env.FACTORY_PAYLOAD_FILE || "",
  });
  writeOutputs(result.outputs, process.env.GITHUB_OUTPUT);
  if (
    process.env.FACTORY_WRITE_SUMMARY !== "false" &&
    result.summaryMarkdown !== ""
  ) {
    writeStepSummary(result.summaryMarkdown, process.env.GITHUB_STEP_SUMMARY);
  }
}
