import {
  escapeMarkdownTableCell,
  normalizeEmDashes,
  renderStageStepSummary,
  renderStickyCard,
  sanitizeInlineText,
} from "#shared/presentation/index.ts";
import { firstString } from "./mutant-planner.ts";
import type { MutantOutcomeRecord } from "./mutation-chain.ts";

export type SurvivorDisposition =
  "actionable-gap" | "equivalent-or-benign" | "no-coverage";

export interface AgentMutantTriageEntry {
  readonly mutantId: string;
  readonly disposition: SurvivorDisposition;
  readonly rationale: string;
  readonly testRecommendation: string;
}

export interface ClassifiedSurvivorRecord {
  readonly mutantId: string;
  readonly path: string;
  readonly line: number;
  readonly mutator: string;
  readonly replacementPreview: string;
  readonly disposition: SurvivorDisposition;
  readonly rationale: string;
  readonly testRecommendation: string;
  readonly source: "agent" | "deterministic";
}

export interface ClassifySurvivorsInput {
  readonly outcomes: readonly MutantOutcomeRecord[];
  readonly agentTriage?: readonly AgentMutantTriageEntry[] | undefined;
  readonly hasCoveringTestCommand: boolean;
}

export interface ClassifiedSurvivorsResult {
  readonly totalEvaluated: number;
  readonly killedCount: number;
  readonly survivedCount: number;
  readonly diffScopedSurvivors: readonly ClassifiedSurvivorRecord[];
  readonly suppressedOutsideDiffCount: number;
  readonly actionableGapCount: number;
  readonly equivalentCount: number;
  readonly noCoverageCount: number;
  readonly hasGateThreshold: false;
}

export interface MutationSummaryReportInput {
  readonly classification: ClassifiedSurvivorsResult;
  readonly chainValid: boolean;
  readonly chainErrors: readonly string[];
  readonly chainFinalDigest: string;
  readonly headSha?: string | undefined;
  readonly model?: string | undefined;
  readonly provider?: string | undefined;
  readonly harness?: string | undefined;
  readonly workflowRunUrl?: string | undefined;
  readonly maxReportItems?: number | undefined;
}

const BENIGN_MUTATOR_PATTERN =
  /^(?:string-literal-log|logging|comment|trace-message|formatting)$/iu;

function deterministicClassification(
  outcome: MutantOutcomeRecord,
  hasCoveringTestCommand: boolean,
): Omit<
  ClassifiedSurvivorRecord,
  "mutantId" | "path" | "line" | "mutator" | "replacementPreview"
> {
  if (!hasCoveringTestCommand) {
    return {
      disposition: "no-coverage",
      rationale: "No covering test command is configured for this partition.",
      testRecommendation: `Configure checks.mutationTesting.coveringTestCommand and add an assertion covering ${outcome.path}:${outcome.line}.`,
      source: "deterministic",
    };
  }
  if (BENIGN_MUTATOR_PATTERN.test(outcome.mutator)) {
    return {
      disposition: "equivalent-or-benign",
      rationale: `Mutator "${outcome.mutator}" only alters diagnostic/non-semantic output.`,
      testRecommendation:
        "No behavioral test required unless log contract is asserted.",
      source: "deterministic",
    };
  }
  return {
    disposition: "actionable-gap",
    rationale: `Diff-scoped ${outcome.mutator} mutant survived covering tests without failing any assertion.`,
    testRecommendation: `Add behavioral test in the covering suite asserting expected outcome when mutating ${outcome.path}:${outcome.line} (${outcome.replacementPreview}).`,
    source: "deterministic",
  };
}

/**
 * Normalize raw `classify-survivors` JSON array from `mutation-test.schema.json`.
 */
export function normalizeAgentSurvivorTriage(
  raw: unknown,
): readonly AgentMutantTriageEntry[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return [];
  }
  const obj = raw as Readonly<Record<string, unknown>>;
  const list = Array.isArray(obj.triage) ? obj.triage : [];
  const entries: AgentMutantTriageEntry[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Readonly<Record<string, unknown>>;
    const mutantId = firstString(rec, "mutant_id", "mutantId") ?? "";
    const disp = rec.disposition;
    if (
      mutantId === "" ||
      (disp !== "actionable-gap" &&
        disp !== "equivalent-or-benign" &&
        disp !== "no-coverage")
    ) {
      continue;
    }
    entries.push({
      mutantId,
      disposition: disp,
      rationale:
        typeof rec.rationale === "string"
          ? sanitizeInlineText(rec.rationale)
          : "Agent survivor triage verdict.",
      testRecommendation: sanitizeInlineText(
        firstString(rec, "test_recommendation", "testRecommendation") ?? "",
      ),
    });
  }
  return entries;
}

/**
 * `classify-survivors`: Classify surviving mutants deterministically and with
 * optional agent triage, enforcing ZERO numeric kill-rate `%` gate.
 */
export function classifySurvivingMutants(
  input: ClassifySurvivorsInput,
): ClassifiedSurvivorsResult {
  const totalEvaluated = input.outcomes.length;
  const killedCount = input.outcomes.filter(
    (o) => o.status === "killed",
  ).length;
  const rawSurvivors = input.outcomes.filter((o) => o.status === "survived");
  const diffSurvivors = rawSurvivors.filter((o) => o.inChangedDiff);
  const suppressedOutsideDiffCount = rawSurvivors.length - diffSurvivors.length;

  const triageMap = new Map(
    (input.agentTriage ?? []).map((entry) => [entry.mutantId, entry]),
  );

  const classifiedAll: ClassifiedSurvivorRecord[] = diffSurvivors.map(
    (outcome) => {
      const { mutantId, path, line, mutator, replacementPreview } = outcome;
      const base = { mutantId, path, line, mutator, replacementPreview };
      const fallback = deterministicClassification(
        outcome,
        input.hasCoveringTestCommand,
      );
      const triage = triageMap.get(mutantId);
      if (triage === undefined || BENIGN_MUTATOR_PATTERN.test(mutator)) {
        return { ...base, ...fallback };
      }
      return {
        ...base,
        disposition: triage.disposition,
        rationale: triage.rationale,
        testRecommendation:
          triage.testRecommendation || fallback.testRecommendation,
        source: "agent",
      };
    },
  );
  const countOf = (disposition: SurvivorDisposition): number =>
    classifiedAll.filter((s) => s.disposition === disposition).length;

  return {
    totalEvaluated,
    killedCount,
    survivedCount: rawSurvivors.length,
    diffScopedSurvivors: classifiedAll,
    suppressedOutsideDiffCount,
    actionableGapCount: countOf("actionable-gap"),
    equivalentCount: countOf("equivalent-or-benign"),
    noCoverageCount: countOf("no-coverage"),
    hasGateThreshold: false,
  };
}

/**
 * Render the sticky PR/issue survivor report (`<!-- automation-run-mutation-tests -->`)
 * and step summary via `#shared/presentation`.
 */
export function renderMutationSummaryReport(
  input: MutationSummaryReportInput,
): { readonly cardMarkdown: string; readonly stepSummaryMarkdown: string } {
  const c = input.classification;
  const shortDigest = input.chainFinalDigest.slice(0, 12);
  const integrityLine = input.chainValid
    ? `SHA-256 chain verified (\`${shortDigest}\`) and per-partition \`git diff --quiet HEAD\` clean.`
    : `INTEGRITY FAILURE: ${input.chainErrors.map(sanitizeInlineText).join("; ")}`;

  const verdict: "pass" | "info" | "fail" = !input.chainValid
    ? "fail"
    : c.actionableGapCount > 0 || c.noCoverageCount > 0
      ? "info"
      : "pass";

  const summary = !input.chainValid
    ? `Mutation verification failed integrity checks (${c.totalEvaluated} mutants evaluated).`
    : c.diffScopedSurvivors.length === 0
      ? `No diff-scoped surviving mutants across ${c.totalEvaluated} evaluated mutants (advisory, zero % gate).`
      : `${c.actionableGapCount} actionable gap(s), ${c.noCoverageCount} uncovered, ${c.equivalentCount} equivalent across ${c.totalEvaluated} mutants (advisory, zero % gate).`;

  const rowLimit = Math.max(1, Math.trunc(input.maxReportItems ?? 25));
  const displayedSurvivors = c.diffScopedSurvivors.slice(0, rowLimit);
  const omittedCount = c.diffScopedSurvivors.length - displayedSurvivors.length;
  const tableLines =
    c.diffScopedSurvivors.length === 0
      ? ["Zero surviving diff mutants detected."]
      : [
          "| File | Line | Mutator | Disposition | Recommended Test |",
          "| --- | ---: | --- | --- | --- |",
          ...displayedSurvivors.map(
            (s) =>
              `| ${escapeMarkdownTableCell(s.path)} | ${s.line} | ${escapeMarkdownTableCell(s.mutator)} | ${escapeMarkdownTableCell(s.disposition)} | ${escapeMarkdownTableCell(s.testRecommendation)} |`,
          ),
          ...(omittedCount > 0
            ? [
                "",
                `Showing ${displayedSurvivors.length} of ${c.diffScopedSurvivors.length} diff survivor(s); download the \`mutation-report\` artifact for the full classification list.`,
              ]
            : []),
        ];

  const detailsBody = normalizeEmDashes(
    [
      `- Chain & workspace integrity: ${integrityLine}`,
      `- Mutants evaluated: ${c.totalEvaluated} (killed: ${c.killedCount}, diff survivors: ${c.diffScopedSurvivors.length}, out-of-diff suppressed: ${c.suppressedOutsideDiffCount})`,
      "- Gate policy: advisory-only (zero numeric % kill-rate gate)",
      "",
      ...tableLines,
    ].join("\n"),
  );

  const cardMarkdown = renderStickyCard({
    capability: "run-mutation-tests",
    heading: "Mutation Testing Report",
    outcome: verdict,
    sha: input.headSha,
    summary,
    meta: {
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.provider === undefined ? {} : { provider: input.provider }),
      ...(input.harness === undefined ? {} : { harness: input.harness }),
      evaluated: c.totalEvaluated,
      diffSurvivors: c.diffScopedSurvivors.length,
      chainDigest: shortDigest,
    },
    links:
      input.workflowRunUrl === undefined
        ? undefined
        : [{ label: "Workflow run", url: input.workflowRunUrl }],
    detailsSummary: `Survivor breakdown (${c.diffScopedSurvivors.length} diff survivor(s), chain ${shortDigest})`,
    detailsBody,
  });

  const stepSummaryMarkdown = renderStageStepSummary({
    stageId: "mutation-testing",
    status: verdict === "fail" ? "fail" : "pass",
    summary,
    sha: input.headSha,
    detailsBody,
  });

  return { cardMarkdown, stepSummaryMarkdown };
}
