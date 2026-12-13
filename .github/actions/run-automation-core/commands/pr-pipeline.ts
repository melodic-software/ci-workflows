/**
 * PR auto-merge eligibility and Dependabot policy subcommands for `run-automation-core`.
 */

import { existsSync, readFileSync } from "node:fs";

import {
  type CheckRunIR,
  type CheckState,
  classifyDependabotPr,
  DEPENDABOT_USER_LOGIN,
  ENABLE_PR_AUTO_MERGE_MUTATION,
  evaluateAutoMergeEligibility,
  hasHumanHoldLabel,
  type MergeableState,
  type PrSnapshotIR,
  type PullRequestMergeMethod,
  parseGitDiffRaw,
  type ReviewDecision,
  type ReviewThreadIR,
  renderStageStepSummary,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

function toCheckState(raw: unknown): CheckState {
  const s = String(raw ?? "").toUpperCase();
  if (
    s === "SUCCESS" ||
    s === "SKIPPED" ||
    s === "NEUTRAL" ||
    s === "PENDING"
  ) {
    return s;
  }
  return "FAILURE";
}

function toMergeableState(raw: unknown): MergeableState {
  const s = String(raw ?? "").toUpperCase();
  if (s === "MERGEABLE" || s === "CONFLICTING") return s;
  return "UNKNOWN";
}

function toReviewDecision(raw: unknown): ReviewDecision {
  const s = String(raw ?? "").toUpperCase();
  if (
    s === "APPROVED" ||
    s === "REVIEW_REQUIRED" ||
    s === "CHANGES_REQUESTED"
  ) {
    return s;
  }
  return null;
}

function toMergeMethod(raw: unknown): PullRequestMergeMethod {
  const s = String(raw ?? "").toUpperCase();
  if (s === "MERGE" || s === "REBASE") return s;
  return "SQUASH";
}

function buildPrSnapshotFromPayload(
  payload: Readonly<Record<string, unknown>>,
): {
  readonly snapshot: PrSnapshotIR;
  readonly labels: readonly string[];
  readonly pullRequestId: string;
  readonly autoMergeEnabledOnPr: boolean;
  readonly inMergeQueue: boolean;
} {
  const prRec =
    payload.pr && typeof payload.pr === "object" && !Array.isArray(payload.pr)
      ? (payload.pr as Record<string, unknown>)
      : payload.pullRequest &&
          typeof payload.pullRequest === "object" &&
          !Array.isArray(payload.pullRequest)
        ? (payload.pullRequest as Record<string, unknown>)
        : {};
  const rawState = String(prRec.state ?? payload.state ?? "OPEN").toUpperCase();
  const state: PrSnapshotIR["state"] =
    rawState === "CLOSED" || rawState === "MERGED" ? rawState : "OPEN";

  const rawChecks = Array.isArray(prRec.checks ?? payload.checks)
    ? ((prRec.checks ?? payload.checks) as unknown[])
    : [];
  const checks: CheckRunIR[] = [];
  for (const c of rawChecks) {
    if (c === null || typeof c !== "object" || Array.isArray(c)) continue;
    const rec = c as Record<string, unknown>;
    checks.push({
      name: String(rec.name ?? "check"),
      kind: rec.kind === "code-review-gate" ? "code-review-gate" : "check",
      state: toCheckState(rec.state ?? rec.conclusion ?? rec.status),
      ...(typeof rec.url === "string" ? { url: rec.url } : {}),
    });
  }

  const rawThreads = Array.isArray(
    prRec.unresolvedThreads ?? payload.unresolvedThreads,
  )
    ? ((prRec.unresolvedThreads ?? payload.unresolvedThreads) as unknown[])
    : [];
  const unresolvedThreads: ReviewThreadIR[] = [];
  for (const t of rawThreads) {
    if (t === null || typeof t !== "object" || Array.isArray(t)) continue;
    const rec = t as Record<string, unknown>;
    if (rec.resolved === true || rec.isResolved === true) continue;
    unresolvedThreads.push({
      id: String(rec.id ?? ""),
      resolved: false,
      outdated: Boolean(rec.outdated ?? rec.isOutdated),
      ...(typeof rec.path === "string" ? { path: rec.path } : {}),
    });
  }

  const rawLabels = Array.isArray(prRec.labels ?? payload.labels)
    ? ((prRec.labels ?? payload.labels) as unknown[])
    : [];
  const labels = rawLabels
    .map((l) =>
      typeof l === "string"
        ? l
        : l && typeof l === "object" && "name" in l
          ? String((l as { readonly name?: unknown }).name ?? "")
          : "",
    )
    .filter(Boolean);

  return {
    snapshot: {
      number: Number(prRec.number ?? payload.prNumber ?? 0),
      headSha: String(payload.headSha ?? prRec.headSha ?? ""),
      baseRef: String(prRec.baseRef ?? payload.baseRef ?? "main"),
      state,
      isDraft: Boolean(prRec.isDraft ?? payload.isDraft),
      mergeable: toMergeableState(prRec.mergeable ?? payload.mergeable),
      reviewDecision: toReviewDecision(
        prRec.reviewDecision ?? payload.reviewDecision,
      ),
      checks,
      unresolvedThreads,
      hadPreviousPassingCi: Boolean(
        prRec.hadPreviousPassingCi ?? payload.hadPreviousPassingCi,
      ),
      ownerGatePending: Boolean(
        prRec.ownerGatePending ?? payload.ownerGatePending,
      ),
    },
    labels,
    pullRequestId: String(
      prRec.nodeId ?? prRec.id ?? payload.pullRequestId ?? "",
    ),
    autoMergeEnabledOnPr: Boolean(
      prRec.autoMergeRequest ?? payload.autoMergeRequest,
    ),
    inMergeQueue: Boolean(prRec.mergeQueueEntry ?? payload.mergeQueueEntry),
  };
}

function handleEvaluateAutoMerge(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx.workspaceDir, ctx.configPath);
  const {
    snapshot,
    labels,
    pullRequestId,
    autoMergeEnabledOnPr,
    inMergeQueue,
  } = buildPrSnapshotFromPayload(payload);
  const mergeEnabled = Boolean(payload.mergeEnabled);
  const pipelineOutcome = String(payload.pipelineOutcome ?? "");
  const cleanVerdictOnHeadSha =
    !payload.verifyHold &&
    (pipelineOutcome === "pass" || pipelineOutcome === "clean");

  const eligibility = evaluateAutoMergeEligibility({
    snapshot,
    labels,
    cleanVerdictOnHeadSha,
    requireCleanVerdict: payload.requireCleanVerdict !== false,
    preferredMergeMethod: toMergeMethod(payload.mergeMethod),
    config,
  });

  const holdPresent = hasHumanHoldLabel(labels);
  let status = "blocked";
  let shouldEnable = false;
  let shouldDisable = false;
  let shouldDequeue = false;
  let shouldEnqueue = false;
  let shouldMerge = false;
  const mergeQueueEnabled = Boolean(payload.mergeQueueEnabled);

  if (!mergeEnabled) {
    status = autoMergeEnabledOnPr ? "disable-requested" : "skipped-disabled";
    shouldDisable = autoMergeEnabledOnPr;
  } else if (eligibility.eligible) {
    status = "eligible";
    shouldEnable = !autoMergeEnabledOnPr;
    shouldEnqueue = mergeQueueEnabled && !inMergeQueue;
    shouldMerge = !mergeQueueEnabled;
  } else {
    status = holdPresent ? "held" : "blocked";
    shouldDequeue = inMergeQueue;
    shouldDisable =
      autoMergeEnabledOnPr &&
      (holdPresent || eligibility.failingCheckNames.length > 0);
  }

  const reason = !mergeEnabled
    ? "Auto-merge disabled in configuration or input"
    : eligibility.blockingReasons.join("; ") || "All merge gates satisfied";
  const mutation = shouldEnable
    ? {
        query: ENABLE_PR_AUTO_MERGE_MUTATION,
        variables: {
          pullRequestId,
          mergeMethod: eligibility.mergeMethod,
        },
      }
    : null;
  const hasMutationStep =
    shouldEnable ||
    shouldDisable ||
    shouldDequeue ||
    shouldEnqueue ||
    shouldMerge;

  return {
    outputs: {
      "result-json": JSON.stringify({
        ...eligibility,
        status,
        reason,
        shouldEnable,
        shouldDisable,
        shouldDequeue,
        shouldEnqueue,
        shouldMerge,
        mutation,
      }),
      "auto-merge-status": status,
      "should-enable": String(shouldEnable),
      "should-disable": String(shouldDisable),
      "should-dequeue": String(shouldDequeue),
      "should-enqueue": String(shouldEnqueue),
      "should-merge": String(shouldMerge),
      "auto-merge-reason": reason,
      "mutation-input-json": mutation ? JSON.stringify(mutation.variables) : "",
    },
    summaryMarkdown: hasMutationStep
      ? ""
      : renderStageStepSummary({
          stageId: "auto-merge",
          status: "skip",
          summary: `${status}: ${reason}`,
          detailsBody: `unresolvedThreads=${snapshot.unresolvedThreads.length}, pendingChecks=${eligibility.pendingCheckNames.length}, failingChecks=${eligibility.failingCheckNames.length}`,
        }),
  };
}

function extractYamlFieldFromBody(body: string, fieldName: string): string {
  const re = new RegExp(`^\\s*${fieldName}:\\s*["']?([^\\r\\n"']+)["']?`, "mu");
  return re.exec(body)?.[1]?.trim() ?? "";
}

function handleClassifyDependabotTier(
  ctx: CommandExecutionContext,
): CommandResult {
  const { workspaceDir, configPath } = ctx;
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(workspaceDir, configPath, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const rawOverrides =
    payload.overrides &&
    typeof payload.overrides === "object" &&
    !Array.isArray(payload.overrides)
      ? (payload.overrides as Record<string, unknown>)
      : {};
  const mergedPolicy = {
    autoTierEnabled:
      typeof rawOverrides.autoTierEnabled === "boolean"
        ? rawOverrides.autoTierEnabled
        : config.dependabot.autoTierEnabled,
    reviewOnlyDependencies: [
      ...config.dependabot.reviewOnlyDependencies,
      ...(Array.isArray(rawOverrides.reviewOnlyDependencies)
        ? rawOverrides.reviewOnlyDependencies.filter(
            (v): v is string => typeof v === "string" && v !== "",
          )
        : []),
    ],
    protectedPathPrefixes: [
      ...config.dependabot.protectedPathPrefixes,
      ...(Array.isArray(rawOverrides.protectedPathPrefixes)
        ? rawOverrides.protectedPathPrefixes.filter(
            (v): v is string => typeof v === "string" && v !== "",
          )
        : []),
    ],
  };

  let changedPaths: string[] = Array.isArray(payload.files)
    ? payload.files
        .map((f) =>
          typeof f === "string"
            ? f
            : f && typeof f === "object"
              ? String(
                  (
                    f as {
                      readonly filename?: unknown;
                      readonly path?: unknown;
                    }
                  ).filename ??
                    (f as { readonly path?: unknown }).path ??
                    "",
                )
              : "",
        )
        .filter(Boolean)
    : [];
  if (
    changedPaths.length === 0 &&
    typeof payload.rawFile === "string" &&
    payload.rawFile !== "" &&
    existsSync(payload.rawFile)
  ) {
    changedPaths = parseGitDiffRaw(readFileSync(payload.rawFile, "utf8")).map(
      (entry) => entry.path,
    );
  }

  const prRec =
    payload.pr && typeof payload.pr === "object" && !Array.isArray(payload.pr)
      ? (payload.pr as Record<string, unknown>)
      : {};
  const body = String(prRec.body ?? payload.body ?? "");
  const authorLogin = String(
    prRec.authorLogin ??
      payload.authorLogin ??
      payload.dependabotLogin ??
      DEPENDABOT_USER_LOGIN,
  );
  const rawAuthorId = prRec.authorId ?? payload.authorId;
  const dependencyName =
    String(
      payload.dependencyName ??
        extractYamlFieldFromBody(body, "dependency-name"),
    ) || String(prRec.title ?? "");
  const dependencyType =
    String(
      payload.dependencyType ??
        extractYamlFieldFromBody(body, "dependency-type"),
    ) || "direct:production";
  const updateType =
    String(
      payload.updateType ?? extractYamlFieldFromBody(body, "update-type"),
    ) || "version-update:semver-major";

  const decision = classifyDependabotPr(
    {
      authorLogin,
      ...(typeof rawAuthorId === "number" || typeof rawAuthorId === "string"
        ? { authorId: rawAuthorId }
        : {}),
      dependencyName,
      dependencyType,
      updateType,
      changedPaths,
    },
    mergedPolicy,
  );
  return {
    outputs: {
      "result-json": JSON.stringify(decision),
      "dependabot-tier": decision.tier,
      "dependabot-skip-ai-review": String(
        decision.tier === "auto-merge-candidate",
      ),
      "dependabot-reasons": decision.reason,
    },
    summaryMarkdown: "",
  };
}

export const PR_PIPELINE_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["evaluate-auto-merge", handleEvaluateAutoMerge],
  ["classify-dependabot-tier", handleClassifyDependabotTier],
];
