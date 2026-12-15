/**
 * PR auto-merge eligibility and Dependabot policy subcommands for `run-automation-core`.
 */

import { existsSync, readFileSync } from "node:fs";

import {
  classifyDependabotPr,
  DEPENDABOT_USER_ID,
  DEPENDABOT_USER_LOGIN,
  type DependabotClassificationResult,
  parseGitDiffRaw,
  WEB_FLOW_USER_ID,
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
  try {
    const repository = (payload.repository as string).toLowerCase();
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

interface DependabotCommit {
  readonly sha: string;
  readonly authorId?: number;
  readonly committerId?: number;
  readonly verified: boolean;
  readonly verificationReason: string;
  readonly message: string;
}

/** The dependencies the commits up to the head name, or none unless Dependabot signed and described each commit. */
function readCommitDependencies(
  payload: Record<string, unknown>,
  headSha: unknown,
): string[] {
  const commits = (payload.commits ?? []) as readonly DependabotCommit[];
  const names = commits.map(({ message }) =>
    [...message.matchAll(/^- dependency-name: *["']?([^"'\s]+)/gmu)].map(
      (match) => String(match[1]),
    ),
  );
  const isReadable =
    !payload.commitsTruncated &&
    commits.at(-1)?.sha === headSha &&
    commits.every(
      (commit, index) =>
        commit.authorId === DEPENDABOT_USER_ID &&
        commit.committerId === WEB_FLOW_USER_ID &&
        commit.verified &&
        commit.verificationReason === "valid" &&
        names[index]?.length,
    );
  return isReadable ? names.flat() : [];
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

  const classify = (name: string): DependabotClassificationResult =>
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
    );
  const names = readCommitDependencies(payload, prRec.headSha);
  const first = classify(dependencyName);
  const decision: DependabotClassificationResult =
    [first, ...names.map(classify)].find(
      ({ tier }) => tier !== "auto-merge-candidate",
    ) ??
    (policyReviewOnly && names.length > 0
      ? first
      : {
          tier: "review-required",
          reason: `Review-only dependencies can't be checked: ${String(payload.policyError ?? "the standards policy or the commits can't be read")}`,
          touchedProtectedPaths: [],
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
