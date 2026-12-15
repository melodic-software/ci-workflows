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
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

function extractYamlFieldFromBody(body: string, fieldName: string): string {
  const re = new RegExp(`^\\s*${fieldName}:\\s*["']?([^\\r\\n"']+)["']?`, "mu");
  return re.exec(body)?.[1]?.trim() ?? "";
}

interface ReviewOnlyEntry {
  readonly repository: string;
  readonly dependency: string;
}

/** The names the standards policy keeps for review here, or undefined without a readable policy. */
function readPolicyReviewOnly(
  payload: Record<string, unknown>,
): string[] | undefined {
  const repository = String(payload.repository ?? "").toLowerCase();
  try {
    const policy = JSON.parse(
      readFileSync(String(payload.policyFile ?? ""), "utf8"),
    ) as { autoMerge: { reviewOnly: readonly ReviewOnlyEntry[] } };
    return policy.autoMerge.reviewOnly
      .filter((entry) => entry.repository.toLowerCase() === repository)
      .map((entry) => entry.dependency.trim());
  } catch {
    return undefined;
  }
}

/** The dependencies that Dependabot's commits name, or none when not all commits were read. */
function readCommitDependencies(payload: Record<string, unknown>): string[] {
  if (!Array.isArray(payload.commits) || payload.commitsTruncated === true) {
    return [];
  }
  return payload.commits.flatMap((commit: { readonly message?: unknown }) =>
    [
      ...String(commit?.message ?? "").matchAll(
        /^- dependency-name: *["']?([^"'\r\n]+)/gmu,
      ),
    ].map((match) => String(match[1]).trim()),
  );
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
  const policyReviewOnly = readPolicyReviewOnly(payload);
  const mergedPolicy = {
    autoTierEnabled:
      typeof rawOverrides.autoTierEnabled === "boolean"
        ? rawOverrides.autoTierEnabled
        : config.dependabot.autoTierEnabled,
    reviewOnlyDependencies: [
      ...config.dependabot.reviewOnlyDependencies,
      ...(policyReviewOnly ?? []),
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

  const named = [
    ...(typeof payload.dependencyName === "string"
      ? [payload.dependencyName]
      : []),
    ...readCommitDependencies(payload),
  ];
  const decisions = [dependencyName, ...named].map((name) =>
    classifyDependabotPr(
      {
        authorLogin,
        ...(typeof rawAuthorId === "number" || typeof rawAuthorId === "string"
          ? { authorId: rawAuthorId }
          : {}),
        dependencyName: name,
        dependencyType,
        updateType,
        changedPaths,
      },
      mergedPolicy,
    ),
  );
  const decision =
    decisions.find(({ tier }) => tier !== "auto-merge-candidate") ??
    (policyReviewOnly !== undefined && named.length > 0
      ? (decisions[0] as DependabotClassificationResult)
      : {
          tier: "review-required",
          reason: `Review-only dependencies can't be checked: ${String(payload.policyError ?? "the standards policy or the commits can't be read")}`,
        });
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
