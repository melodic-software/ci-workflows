/**
 * PR auto-merge eligibility and Dependabot policy subcommands for `run-automation-core`.
 */

import { existsSync, readFileSync } from "node:fs";

import {
  classifyDependabotPr,
  DEPENDABOT_USER_LOGIN,
  parseGitDiffRaw,
} from "#automation-core";
import { handleEvaluateAutoMerge } from "./auto-merge-eval.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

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
