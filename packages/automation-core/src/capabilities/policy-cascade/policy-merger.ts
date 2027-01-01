import { stripBiDiControlChars } from "#shared/presentation/index.ts";
import { utf8ByteLength } from "#shared/runtime/index.ts";

import {
  type BreakGlassEvaluationResult,
  comparePathsByDepth,
  normalizePolicyPath,
  type PolicySelfEditResult,
} from "./policy-discovery.ts";

export type PolicyLayerKind =
  "org-defaults" | "repo-policy" | "repo-threat-model-fallback" | "nested-directory";

export interface PolicyDocumentInput {
  readonly path: string;
  readonly content: string;
  readonly sha?: string | undefined;
}

export interface PolicyLayerSource {
  readonly kind: PolicyLayerKind;
  readonly path: string;
  readonly bytes: number;
  readonly sha?: string | undefined;
}

export interface MergePolicyCascadeInput {
  readonly orgDefaults?: PolicyDocumentInput | null | undefined;
  readonly repoPolicy?: PolicyDocumentInput | null | undefined;
  readonly fallbackThreatModel?: PolicyDocumentInput | null | undefined;
  readonly nestedPolicies?: readonly PolicyDocumentInput[] | undefined;
  readonly touchedDirectories?: readonly string[] | undefined;
  readonly selfEdit: PolicySelfEditResult;
  readonly breakGlass: BreakGlassEvaluationResult;
  readonly maxTotalChars?: number | undefined;
}

export interface MergedPolicyCascade {
  readonly sources: readonly PolicyLayerSource[];
  readonly usedFallbackThreatModel: boolean;
  readonly nestedPathsIncluded: readonly string[];
  readonly policySelfEdit: boolean;
  readonly policySelfEditPaths: readonly string[];
  readonly breakGlassEligible: boolean;
  readonly breakGlassReason: string;
  readonly truncated: boolean;
  readonly markdown: string;
  readonly policyDigestInput: string;
}

const DEFAULT_MAX_TOTAL_CHARS = 32_768;

function sanitizeLayerText(raw: string): string {
  return stripBiDiControlChars(raw).replace(/\r\n?/gu, "\n").trim();
}

function parentDirectoryOf(filePath: string): string {
  const idx = filePath.lastIndexOf("/");
  return idx <= 0 ? "" : filePath.slice(0, idx);
}

function filterAndSortNestedPolicies(
  nestedPolicies: readonly PolicyDocumentInput[] | undefined,
  touchedDirectories: readonly string[] | undefined,
): readonly PolicyDocumentInput[] {
  if (!nestedPolicies || nestedPolicies.length === 0) {
    return Object.freeze([]);
  }
  const touchedSet =
    touchedDirectories === undefined
      ? null
      : new Set(touchedDirectories.map(normalizePolicyPath).filter(Boolean));
  const deduped = new Map<string, PolicyDocumentInput>();
  for (const doc of nestedPolicies) {
    const normalizedPath = normalizePolicyPath(doc.path);
    if (normalizedPath === "") continue;
    const cleaned = sanitizeLayerText(doc.content);
    if (cleaned === "") continue;
    const parentDir = parentDirectoryOf(normalizedPath);
    if (parentDir === "") continue;
    if (touchedSet !== null && !touchedSet.has(parentDir)) continue;
    deduped.set(normalizedPath, {
      path: normalizedPath,
      content: cleaned,
      ...(doc.sha === undefined ? {} : { sha: doc.sha }),
    });
  }
  return Object.freeze([...deduped.values()].sort((a, b) => comparePathsByDepth(a.path, b.path)));
}

export function mergePolicyCascade(input: MergePolicyCascadeInput): MergedPolicyCascade {
  const maxTotalChars = Math.max(1024, Math.trunc(input.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS));
  const sources: PolicyLayerSource[] = [];
  const sections: string[] = [
    "# Resolved Review Policy Context",
    "",
    "Precedence: Nested directory policy > Repository policy > Organization defaults. Organization defaults come from `main` of `melodic-software/standards`; all other files come from the default branch of this repository. None comes from the pull request.",
  ];

  if (input.selfEdit.policySelfEdit) {
    sections.push(
      "",
      `> **CHANGES REVIEW RULES:** ${input.selfEdit.reason}. The rules below come from the default branch and apply to this pull request. Judge what the change means: only a looser review rule or merge rule waits for the owner, a changed path does not. Break-glass is disabled.`,
    );
  }
  if (input.breakGlass.eligible) {
    sections.push("", `> **TRUSTED BREAK-GLASS ELIGIBLE:** ${input.breakGlass.reason}.`);
  }

  const appendLayer = (kind: PolicyLayerKind, heading: string, doc: PolicyDocumentInput) => {
    const normalizedPath = normalizePolicyPath(doc.path);
    const cleaned = sanitizeLayerText(doc.content);
    if (normalizedPath === "" || cleaned === "") return false;
    sources.push(
      Object.freeze({
        kind,
        path: normalizedPath,
        bytes: utf8ByteLength(cleaned),
        ...(doc.sha === undefined ? {} : { sha: doc.sha }),
      }),
    );
    sections.push("", `## ${heading} (\`${normalizedPath}\`)`, "", cleaned);
    return true;
  };

  if (input.orgDefaults) {
    appendLayer("org-defaults", "Organization Policy Defaults", input.orgDefaults);
  }

  let usedFallbackThreatModel = false;
  const repoAdded = input.repoPolicy
    ? appendLayer("repo-policy", "Repository Review Policy", input.repoPolicy)
    : false;
  if (!repoAdded && input.fallbackThreatModel) {
    usedFallbackThreatModel = appendLayer(
      "repo-threat-model-fallback",
      "Repository Owner Threat Model (Fallback Policy)",
      input.fallbackThreatModel,
    );
  }

  const nestedDocs = filterAndSortNestedPolicies(input.nestedPolicies, input.touchedDirectories);
  const nestedPathsIncluded: string[] = [];
  for (const doc of nestedDocs) {
    if (appendLayer("nested-directory", "Nested Directory Policy", doc)) {
      nestedPathsIncluded.push(doc.path);
    }
  }

  if (sources.length === 0) {
    sections.push(
      "",
      "## Default Fallback",
      "",
      "No repository or organization policy files were staged; apply default conservative security and correctness review criteria.",
    );
  }

  const rawMarkdown = `${sections.join("\n")}\n`;
  const truncated = rawMarkdown.length > maxTotalChars;
  const markdown = truncated
    ? `${rawMarkdown.slice(0, maxTotalChars - 64)}\n\n<!-- policy-context truncated at ${maxTotalChars} chars -->\n`
    : rawMarkdown;

  const digestLines = [
    `selfEdit=${String(input.selfEdit.policySelfEdit)}`,
    `breakGlass=${String(input.breakGlass.eligible)}`,
    ...sources.map((s) => `${s.kind}:${s.path}:${s.sha ?? String(s.bytes)}`),
  ];

  return Object.freeze({
    sources: Object.freeze(sources),
    usedFallbackThreatModel,
    nestedPathsIncluded: Object.freeze(nestedPathsIncluded),
    policySelfEdit: input.selfEdit.policySelfEdit,
    policySelfEditPaths: input.selfEdit.matchedPaths,
    breakGlassEligible: input.breakGlass.eligible,
    breakGlassReason: input.breakGlass.reason,
    truncated,
    markdown,
    policyDigestInput: digestLines.join("\n"),
  });
}
