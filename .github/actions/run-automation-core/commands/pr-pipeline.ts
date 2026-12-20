/**
 * PR auto-merge eligibility and Dependabot policy subcommands for `run-automation-core`.
 */

import { existsSync, readFileSync } from "node:fs";

import {
  classifyDependabotPr,
  DEPENDABOT_USER_LOGIN,
  type DependabotClassificationResult,
  parseGitDiffRaw,
} from "#automation-core";
import { handleEvaluateAutoMerge } from "./auto-merge-eval.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  evaluateV3TrustTier,
  extractDependabotEcosystem,
  type ParsedDependabotUpdate,
  type PolicyTrustTier,
  readVerifiedCommitUpdates,
  type StandardsDependabotPolicy,
} from "./dependabot-commit-metadata.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

interface ReviewOnlyEntry {
  readonly repository: string;
  readonly dependency: string;
}

interface MergedDependabotPolicy {
  readonly autoTierEnabled: boolean;
  readonly reviewOnlyDependencies: readonly string[];
  readonly protectedPathPrefixes: readonly string[];
}

interface ClassifyUpdateOptions {
  readonly authorLogin: string;
  readonly rawAuthorId: unknown;
  readonly defaultDependencyType: string;
  readonly defaultUpdateType: string;
  readonly changedPaths: readonly string[];
  readonly mergedPolicy: MergedDependabotPolicy;
  readonly standardsPolicy: StandardsDependabotPolicy | undefined;
  readonly ecosystem: string;
}

const TIER_SEVERITY: Readonly<
  Record<DependabotClassificationResult["tier"], number>
> = {
  "auto-merge-candidate": 0,
  "review-required": 1,
  "manual-review": 2,
  "not-dependabot": 3,
};

function asObjectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && v !== "")
    : [];
}

/** Read review-only dependencies and optional v3 trustTiers from the standards policy. */
function readStandardsPolicy(
  payload: Record<string, unknown>,
): StandardsDependabotPolicy | undefined {
  try {
    const repository = (payload.repository as string).toLowerCase();
    const policy = JSON.parse(
      readFileSync(String(payload.policyFile ?? ""), "utf8"),
    ) as {
      autoMerge: {
        reviewOnly: readonly ReviewOnlyEntry[];
        ecosystems?: readonly string[];
      };
      trustTiers?: Readonly<Record<string, PolicyTrustTier>>;
    };
    const reviewOnly = policy.autoMerge.reviewOnly
      .filter((entry) => entry.repository.toLowerCase() === repository)
      .map((entry) => entry.dependency.trim());
    return {
      reviewOnly,
      ...(policy.trustTiers && typeof policy.trustTiers === "object"
        ? { trustTiers: policy.trustTiers }
        : {}),
      ...(Array.isArray(policy.autoMerge.ecosystems)
        ? { ecosystems: policy.autoMerge.ecosystems }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function extractFilePath(entry: unknown): string {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return "";
  const rec = entry as {
    readonly filename?: unknown;
    readonly path?: unknown;
  };
  return String(rec.filename ?? rec.path ?? "");
}

function resolveChangedPaths(payload: Record<string, unknown>): string[] {
  const fromFiles = Array.isArray(payload.files)
    ? payload.files.map(extractFilePath).filter(Boolean)
    : [];
  if (fromFiles.length > 0) return fromFiles;
  if (typeof payload.rawFile === "string" && existsSync(payload.rawFile)) {
    return parseGitDiffRaw(readFileSync(payload.rawFile, "utf8")).map(
      (entry) => entry.path,
    );
  }
  return [];
}

function classifySingleUpdate(
  update: ParsedDependabotUpdate,
  opts: ClassifyUpdateOptions,
): DependabotClassificationResult {
  const resolvedUpdateType = update.updateType ?? opts.defaultUpdateType;
  const resolvedDependencyType =
    update.dependencyType ?? opts.defaultDependencyType;
  const base = classifyDependabotPr(
    {
      authorLogin: opts.authorLogin,
      ...(typeof opts.rawAuthorId === "number" ||
      typeof opts.rawAuthorId === "string"
        ? { authorId: opts.rawAuthorId }
        : {}),
      dependencyName: update.dependencyName,
      dependencyType: resolvedDependencyType,
      updateType: resolvedUpdateType,
      changedPaths: opts.changedPaths,
    },
    opts.mergedPolicy,
  );
  if (base.tier === "not-dependabot" || base.tier === "manual-review") {
    return base;
  }
  if (resolvedUpdateType.includes("semver-major")) {
    return {
      tier: "manual-review",
      reason: "Major semver bump requires manual human review",
      touchedProtectedPaths: [],
    };
  }
  const depLower = update.dependencyName.trim().toLowerCase();
  const isReviewOnly = opts.mergedPolicy.reviewOnlyDependencies.some(
    (dep) => dep.trim().toLowerCase() === depLower,
  );
  if (
    !opts.mergedPolicy.autoTierEnabled ||
    isReviewOnly ||
    !opts.standardsPolicy
  ) {
    return base;
  }
  const v3 = evaluateV3TrustTier(
    opts.standardsPolicy,
    opts.ecosystem,
    update,
    resolvedUpdateType,
  );
  return v3
    ? { tier: v3.tier, reason: v3.reason, touchedProtectedPaths: [] }
    : base;
}

function selectStrictestDecision(
  candidates: readonly DependabotClassificationResult[],
  canTrustAuto: boolean,
  policyError: unknown,
): DependabotClassificationResult {
  const fallback: DependabotClassificationResult = {
    tier: "review-required",
    reason: `Review-only dependencies can't be checked: ${String(policyError ?? "the standards policy or the commits can't be read")}`,
    touchedProtectedPaths: [],
  };
  const first = candidates[0];
  if (!first) return fallback;
  const strictest = candidates.reduce((best, item) =>
    TIER_SEVERITY[item.tier] > TIER_SEVERITY[best.tier] ? item : best,
  );
  if (strictest.tier !== "auto-merge-candidate") return strictest;
  return canTrustAuto ? strictest : fallback;
}

function handleClassifyDependabotTier(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const rawOverrides = asObjectRecord(payload.overrides);
  const standardsPolicy = readStandardsPolicy(payload);
  const mergedPolicy: MergedDependabotPolicy = {
    autoTierEnabled:
      typeof rawOverrides.autoTierEnabled === "boolean"
        ? rawOverrides.autoTierEnabled
        : config.dependabot.autoTierEnabled,
    reviewOnlyDependencies: [
      ...config.dependabot.reviewOnlyDependencies,
      ...(standardsPolicy?.reviewOnly ?? []),
      ...readStringArray(rawOverrides.reviewOnlyDependencies),
    ],
    protectedPathPrefixes: [
      ...config.dependabot.protectedPathPrefixes,
      ...readStringArray(rawOverrides.protectedPathPrefixes),
    ],
  };

  const prRec = asObjectRecord(payload.pr);
  const classifyOpts: ClassifyUpdateOptions = {
    authorLogin: String(
      prRec.authorLogin ??
        payload.authorLogin ??
        payload.dependabotLogin ??
        DEPENDABOT_USER_LOGIN,
    ),
    rawAuthorId: prRec.authorId ?? payload.authorId,
    defaultDependencyType: String(
      payload.dependencyType ?? "direct:production",
    ),
    defaultUpdateType: String(
      payload.updateType ?? "version-update:semver-major",
    ),
    changedPaths: resolveChangedPaths(payload),
    mergedPolicy,
    standardsPolicy,
    ecosystem: extractDependabotEcosystem(
      prRec.headRef ?? payload.headRef ?? "",
    ),
  };
  const updates = readVerifiedCommitUpdates(payload, prRec.headSha);
  const dependencyName = String(payload.dependencyName ?? prRec.title ?? "");
  const candidates =
    updates.length > 0
      ? updates.map((update) => classifySingleUpdate(update, classifyOpts))
      : [
          classifySingleUpdate(
            { dependencyName },
            { ...classifyOpts, standardsPolicy: undefined },
          ),
        ];
  const decision = selectStrictestDecision(
    candidates,
    Boolean(standardsPolicy && updates.length > 0),
    payload.policyError,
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
