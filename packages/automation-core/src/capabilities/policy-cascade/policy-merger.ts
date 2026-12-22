/**
 * Pure hierarchical policy cascade merger.
 * Composes base-branch org defaults -> repo policy (with owner-threat-model fallback)
 * -> touched-directory nested `REVIEW-POLICY.md` layers into one bounded Markdown
 * `policy-context.md` artifact. Zero Node builtins, zero I/O.
 */

import { stripBiDiControlChars } from "#shared/presentation/index.ts";
import {
  type BreakGlassEvaluationResult,
  normalizePolicyPath,
  type PolicySelfEditResult,
} from "./policy-discovery.ts";

export type PolicyLayerKind =
  | "org-defaults"
  | "repo-policy"
  | "repo-threat-model-fallback"
  | "nested-directory";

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
    touchedDirectories !== undefined
      ? new Set(touchedDirectories.map(normalizePolicyPath).filter(Boolean))
      : null;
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
      ...(doc.sha !== undefined ? { sha: doc.sha } : {}),
    });
  }
  return Object.freeze(
    [...deduped.values()].sort((a, b) => {
      const depthDiff = a.path.split("/").length - b.path.split("/").length;
      return depthDiff !== 0 ? depthDiff : a.path.localeCompare(b.path);
    }),
  );
}

/**
 * Merge trusted base-branch policy documents in strict precedence order:
 * org defaults -> repo `docs/review/policy.md` (or `owner-threat-model.md` fallback)
 * -> nested `REVIEW-POLICY.md` files for touched directories only.
 */
export function mergePolicyCascade(
  input: MergePolicyCascadeInput,
): MergedPolicyCascade {
  const maxTotalChars = Math.max(
    1024,
    Math.trunc(input.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS),
  );
  const sources: PolicyLayerSource[] = [];
  const sections: string[] = [
    "# Resolved Review Policy Context (Base Branch Only)",
    "",
    "Precedence: Nested directory policy > Repository policy > Organization defaults. All files resolved strictly from the trusted base branch.",
  ];

  if (input.selfEdit.policySelfEdit) {
    sections.push(
      "",
      `> **FAIL-CLOSED POLICY SELF-EDIT DETECTED:** ${input.selfEdit.reason}. Enforcing security and human review required; break-glass disabled.`,
    );
  }
  if (input.breakGlass.eligible) {
    sections.push(
      "",
      `> **TRUSTED BREAK-GLASS ELIGIBLE:** ${input.breakGlass.reason}.`,
    );
  }

  const appendLayer = (
    kind: PolicyLayerKind,
    heading: string,
    doc: PolicyDocumentInput,
  ) => {
    const normalizedPath = normalizePolicyPath(doc.path);
    const cleaned = sanitizeLayerText(doc.content);
    if (normalizedPath === "" || cleaned === "") return false;
    sources.push(
      Object.freeze({
        kind,
        path: normalizedPath,
        bytes: cleaned.length,
        ...(doc.sha !== undefined ? { sha: doc.sha } : {}),
      }),
    );
    sections.push("", `## ${heading} (\`${normalizedPath}\`)`, "", cleaned);
    return true;
  };

  if (input.orgDefaults) {
    appendLayer(
      "org-defaults",
      "Organization Policy Defaults",
      input.orgDefaults,
    );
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

  const nestedDocs = filterAndSortNestedPolicies(
    input.nestedPolicies,
    input.touchedDirectories,
  );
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
      "No repository or organization policy files were staged on the base branch; apply default conservative security and correctness review criteria.",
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
