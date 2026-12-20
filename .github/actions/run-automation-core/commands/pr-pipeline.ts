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

const TIER_SEVERITY: Readonly<
  Record<DependabotClassificationResult["tier"], number>
> = {
  "auto-merge-candidate": 0,
  "review-required": 1,
  "manual-review": 2,
  "not-dependabot": 3,
};

function classifySingleUpdate(
  update: ParsedDependabotUpdate,
  opts: {
    readonly authorLogin: string;
    readonly rawAuthorId: unknown;
    readonly defaultDependencyType: string;
    readonly defaultUpdateType: string;
    readonly changedPaths: readonly string[];
    readonly mergedPolicy: {
      readonly autoTierEnabled: boolean;
      readonly reviewOnlyDependencies: readonly string[];
      readonly protectedPathPrefixes: readonly string[];
    };
    readonly standardsPolicy: StandardsDependabotPolicy | undefined;
    readonly ecosystem: string;
  },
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
  if (!opts.mergedPolicy.autoTierEnabled) return base;
  const depLower = update.dependencyName.trim().toLowerCase();
  if (
    opts.mergedPolicy.reviewOnlyDependencies.some(
      (dep) => dep.trim().toLowerCase() === depLower,
    )
  ) {
    return base;
  }
  if (!opts.standardsPolicy) return base;
  const v3 = evaluateV3TrustTier(
    opts.standardsPolicy,
    opts.ecosystem,
    update,
    resolvedUpdateType,
  );
  if (!v3) return base;
  return {
    tier: v3.tier,
    reason: v3.reason,
    touchedProtectedPaths: [],
  };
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
  const rawOverrides =
    payload.overrides &&
    typeof payload.overrides === "object" &&
    !Array.isArray(payload.overrides)
      ? (payload.overrides as Record<string, unknown>)
      : {};
  const standardsPolicy = readStandardsPolicy(payload);
  const mergedPolicy = {
    autoTierEnabled:
      typeof rawOverrides.autoTierEnabled === "boolean"
        ? rawOverrides.autoTierEnabled
        : config.dependabot.autoTierEnabled,
    reviewOnlyDependencies: [
      ...config.dependabot.reviewOnlyDependencies,
      ...(standardsPolicy?.reviewOnly ?? []),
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
  const authorLogin = String(
    prRec.authorLogin ??
      payload.authorLogin ??
      payload.dependabotLogin ??
      DEPENDABOT_USER_LOGIN,
  );
  const rawAuthorId = prRec.authorId ?? payload.authorId;
  const dependencyName = String(payload.dependencyName ?? prRec.title ?? "");
  const defaultDependencyType = String(
    payload.dependencyType ?? "direct:production",
  );
  const defaultUpdateType = String(
    payload.updateType ?? "version-update:semver-major",
  );
  const ecosystem = extractDependabotEcosystem(
    prRec.headRef ?? payload.headRef ?? "",
  );
  const classifyOpts = {
    authorLogin,
    rawAuthorId,
    defaultDependencyType,
    defaultUpdateType,
    changedPaths,
    mergedPolicy,
    standardsPolicy,
    ecosystem,
  };
  const updates = readVerifiedCommitUpdates(payload, prRec.headSha);
  const candidates =
    updates.length > 0
      ? updates.map((update) => classifySingleUpdate(update, classifyOpts))
      : [
          classifySingleUpdate(
            { dependencyName },
            { ...classifyOpts, standardsPolicy: undefined },
          ),
        ];
  const strictest = candidates.reduce((best, item) =>
    TIER_SEVERITY[item.tier] > TIER_SEVERITY[best.tier] ? item : best,
  );
  const decision: DependabotClassificationResult =
    strictest.tier !== "auto-merge-candidate"
      ? strictest
      : standardsPolicy && updates.length > 0
        ? strictest
        : {
            tier: "review-required",
            reason: `Review-only dependencies can't be checked: ${String(payload.policyError ?? "the standards policy or the commits can't be read")}`,
            touchedProtectedPaths: [],
          };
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
