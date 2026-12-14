import { sha256Hex } from "#shared/runtime/index.ts";
import type { MutantCandidate } from "./mutant-planner.ts";

export type MutantExecutionStatus =
  | "killed"
  | "survived"
  | "error"
  | "timeout"
  | "equivalent-skip";

export interface MutantOutcomeRecord {
  readonly mutantId: string;
  readonly path: string;
  readonly line: number;
  readonly mutator: string;
  readonly status: MutantExecutionStatus;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly restored: boolean;
  readonly inChangedDiff: boolean;
  readonly replacementPreview: string;
}

export interface GenerationChainLink {
  readonly schemaVersion: 1;
  readonly stage: "generation";
  readonly previousDigest: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mutantCount: number;
  readonly payloadHash: string;
  readonly chainDigest: string;
}

export interface PartitionExecutionReceipt {
  readonly schemaVersion: 1;
  readonly stage: "execution";
  readonly previousDigest: string;
  readonly partitionIndex: number;
  readonly partitionId: string;
  readonly preRunGitDiffClean: boolean;
  readonly partitionGitDiffClean: boolean;
  readonly outcomes: readonly MutantOutcomeRecord[];
  readonly payloadHash: string;
  readonly chainDigest: string;
}

export interface MergedExecutionReceipt {
  readonly schemaVersion: 1;
  readonly stage: "merge";
  readonly previousDigests: readonly string[];
  readonly totalEvaluated: number;
  readonly killedCount: number;
  readonly survivedCount: number;
  readonly allPartitionsGitDiffClean: boolean;
  readonly payloadHash: string;
  readonly chainDigest: string;
}

export interface ClassifiedSurvivorDigestInput {
  readonly mutantId: string;
  readonly disposition: string;
}

export interface ClassificationChainLink {
  readonly schemaVersion: 1;
  readonly stage: "classification";
  readonly previousDigest: string;
  readonly survivorCount: number;
  readonly hasGateThreshold: false;
  readonly payloadHash: string;
  readonly chainDigest: string;
}

export interface MutationChainVerificationInput {
  readonly generation: GenerationChainLink;
  readonly mutants: readonly MutantCandidate[];
  readonly partitionReceipts: readonly PartitionExecutionReceipt[];
  readonly mergeReceipt: MergedExecutionReceipt;
  readonly classification: ClassificationChainLink;
  readonly classifiedSurvivors: readonly ClassifiedSurvivorDigestInput[];
}

export interface MutationChainVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly rootDigest: string;
  readonly finalDigest: string;
}

export const GENESIS_CHAIN_DIGEST = "0".repeat(64);

function computeGenerationPayloadHash(
  baseSha: string,
  headSha: string,
  mutants: readonly MutantCandidate[],
): string {
  const canonical = mutants
    .map((m) => ({
      id: m.id,
      path: m.path,
      line: m.line,
      mutator: m.mutator,
      oldHash: sha256Hex(m.oldString),
      newHash: sha256Hex(m.newString),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return sha256Hex(JSON.stringify({ baseSha, headSha, mutants: canonical }));
}

function computePartitionPayloadHash(
  receipt: Omit<PartitionExecutionReceipt, "payloadHash" | "chainDigest">,
): string {
  const canonicalOutcomes = [...receipt.outcomes]
    .map((o) => ({
      mutantId: o.mutantId,
      path: o.path,
      line: o.line,
      status: o.status,
      exitCode: o.exitCode,
      restored: o.restored,
    }))
    .sort((a, b) => a.mutantId.localeCompare(b.mutantId));
  return sha256Hex(
    JSON.stringify({
      partitionIndex: receipt.partitionIndex,
      partitionId: receipt.partitionId,
      preRunGitDiffClean: receipt.preRunGitDiffClean,
      partitionGitDiffClean: receipt.partitionGitDiffClean,
      outcomes: canonicalOutcomes,
    }),
  );
}

function computeMergePayloadHash(
  previousDigests: readonly string[],
  counts: {
    readonly totalEvaluated: number;
    readonly killedCount: number;
    readonly survivedCount: number;
    readonly allPartitionsGitDiffClean: boolean;
  },
): string {
  return sha256Hex(
    JSON.stringify({
      previousDigests: [...previousDigests].sort(),
      totalEvaluated: counts.totalEvaluated,
      killedCount: counts.killedCount,
      survivedCount: counts.survivedCount,
      allPartitionsGitDiffClean: counts.allPartitionsGitDiffClean,
    }),
  );
}

function computeClassificationPayloadHash(
  survivors: readonly ClassifiedSurvivorDigestInput[],
): string {
  const canonical = [...survivors]
    .map((s) => ({ mutantId: s.mutantId, disposition: s.disposition }))
    .sort((a, b) => a.mutantId.localeCompare(b.mutantId));
  return sha256Hex(
    JSON.stringify({ hasGateThreshold: false, survivors: canonical }),
  );
}

/** Build step 1 SHA-256 chain link committing generated mutants. */
export function buildGenerationChainLink(input: {
  readonly baseSha: string;
  readonly headSha: string;
  readonly mutants: readonly MutantCandidate[];
}): GenerationChainLink {
  const payloadHash = computeGenerationPayloadHash(
    input.baseSha,
    input.headSha,
    input.mutants,
  );
  const chainDigest = sha256Hex(
    `generation|${GENESIS_CHAIN_DIGEST}|${payloadHash}`,
  );
  return {
    schemaVersion: 1,
    stage: "generation",
    previousDigest: GENESIS_CHAIN_DIGEST,
    baseSha: input.baseSha,
    headSha: input.headSha,
    mutantCount: input.mutants.length,
    payloadHash,
    chainDigest,
  };
}

/** Build step 2 per-partition SHA-256 receipt bound to generation digest and clean restore check. */
export function buildPartitionExecutionReceipt(input: {
  readonly generationDigest: string;
  readonly partitionIndex: number;
  readonly partitionId: string;
  readonly preRunGitDiffClean: boolean;
  readonly partitionGitDiffClean: boolean;
  readonly outcomes: readonly MutantOutcomeRecord[];
}): PartitionExecutionReceipt {
  const base = {
    schemaVersion: 1 as const,
    stage: "execution" as const,
    previousDigest: input.generationDigest,
    partitionIndex: input.partitionIndex,
    partitionId: input.partitionId,
    preRunGitDiffClean: input.preRunGitDiffClean,
    partitionGitDiffClean: input.partitionGitDiffClean,
    outcomes: input.outcomes,
  };
  const payloadHash = computePartitionPayloadHash(base);
  const chainDigest = sha256Hex(
    `execution|${input.generationDigest}|${payloadHash}`,
  );
  return { ...base, payloadHash, chainDigest };
}

/** Build step 3 merged execution receipt linking all partition SHA-256 digests. */
export function buildMergedExecutionReceipt(input: {
  readonly partitionReceipts: readonly PartitionExecutionReceipt[];
}): MergedExecutionReceipt {
  const sorted = [...input.partitionReceipts].sort(
    (a, b) => a.partitionIndex - b.partitionIndex,
  );
  const previousDigests = sorted.map((r) => r.chainDigest);
  const outcomes = sorted.flatMap((r) => r.outcomes);
  const totalEvaluated = outcomes.length;
  const killedCount = outcomes.filter((o) => o.status === "killed").length;
  const survivedCount = outcomes.filter((o) => o.status === "survived").length;
  const allPartitionsGitDiffClean = sorted.every(
    (r) =>
      r.preRunGitDiffClean &&
      r.partitionGitDiffClean &&
      r.outcomes.every((o) => o.restored),
  );
  const counts = {
    totalEvaluated,
    killedCount,
    survivedCount,
    allPartitionsGitDiffClean,
  };
  const payloadHash = computeMergePayloadHash(previousDigests, counts);
  const chainDigest = sha256Hex(
    `merge|${previousDigests.join(",")}|${payloadHash}`,
  );
  return {
    schemaVersion: 1,
    stage: "merge",
    previousDigests,
    ...counts,
    payloadHash,
    chainDigest,
  };
}

/** Build step 4 final classification chain link anchored to merged execution digest. */
export function buildClassificationChainLink(input: {
  readonly mergeDigest: string;
  readonly classifiedSurvivors: readonly ClassifiedSurvivorDigestInput[];
}): ClassificationChainLink {
  const payloadHash = computeClassificationPayloadHash(
    input.classifiedSurvivors,
  );
  const chainDigest = sha256Hex(
    `classification|${input.mergeDigest}|${payloadHash}`,
  );
  return {
    schemaVersion: 1,
    stage: "classification",
    previousDigest: input.mergeDigest,
    survivorCount: input.classifiedSurvivors.length,
    hasGateThreshold: false,
    payloadHash,
    chainDigest,
  };
}

function verifyPartitionsAndOutcomes(
  input: MutationChainVerificationInput,
  errors: string[],
): void {
  const knownMutantIds = new Set(input.mutants.map((m) => m.id));
  const seenOutcomes = new Set<string>();
  const expectedGenDigest = input.generation.chainDigest;

  for (const receipt of input.partitionReceipts) {
    if (receipt.previousDigest !== expectedGenDigest) {
      errors.push(
        `Partition "${receipt.partitionId}" previousDigest does not match generation chainDigest`,
      );
    }
    if (!receipt.preRunGitDiffClean || !receipt.partitionGitDiffClean) {
      errors.push(
        `Partition "${receipt.partitionId}" violated clean git diff invariant (git diff --quiet HEAD)`,
      );
    }
    const expectedPayload = computePartitionPayloadHash(receipt);
    const expectedChain = sha256Hex(
      `execution|${receipt.previousDigest}|${expectedPayload}`,
    );
    if (
      receipt.payloadHash !== expectedPayload ||
      receipt.chainDigest !== expectedChain
    ) {
      errors.push(
        `Partition "${receipt.partitionId}" receipt SHA-256 digest mismatch (tampered execution receipt)`,
      );
    }
    for (const outcome of receipt.outcomes) {
      if (!outcome.restored) {
        errors.push(`Mutant "${outcome.mutantId}" failed restore check`);
      }
      if (!knownMutantIds.has(outcome.mutantId)) {
        errors.push(
          `Execution receipt references unknown mutant "${outcome.mutantId}"`,
        );
      }
      if (seenOutcomes.has(outcome.mutantId)) {
        errors.push(
          `Duplicate execution outcome recorded for mutant "${outcome.mutantId}"`,
        );
      }
      seenOutcomes.add(outcome.mutantId);
    }
  }
}

/**
 * Cryptographically verify the entire generation -> partition execution ->
 * merge -> classification SHA-256 chain and clean workspace invariants.
 */
export function verifyMutationChain(
  input: MutationChainVerificationInput,
): MutationChainVerificationResult {
  const errors: string[] = [];
  const expectedGenPayload = computeGenerationPayloadHash(
    input.generation.baseSha,
    input.generation.headSha,
    input.mutants,
  );
  const expectedGenChain = sha256Hex(
    `generation|${GENESIS_CHAIN_DIGEST}|${expectedGenPayload}`,
  );
  if (
    input.generation.previousDigest !== GENESIS_CHAIN_DIGEST ||
    input.generation.payloadHash !== expectedGenPayload ||
    input.generation.chainDigest !== expectedGenChain
  ) {
    errors.push("Generation chain link SHA-256 verification failed");
  }

  verifyPartitionsAndOutcomes(input, errors);

  const partitionDigests = [...input.partitionReceipts]
    .sort((a, b) => a.partitionIndex - b.partitionIndex)
    .map((r) => r.chainDigest);
  const expectedMergePayload = computeMergePayloadHash(partitionDigests, {
    totalEvaluated: input.mergeReceipt.totalEvaluated,
    killedCount: input.mergeReceipt.killedCount,
    survivedCount: input.mergeReceipt.survivedCount,
    allPartitionsGitDiffClean: input.mergeReceipt.allPartitionsGitDiffClean,
  });
  const expectedMergeChain = sha256Hex(
    `merge|${partitionDigests.join(",")}|${expectedMergePayload}`,
  );
  if (
    !input.mergeReceipt.allPartitionsGitDiffClean ||
    input.mergeReceipt.payloadHash !== expectedMergePayload ||
    input.mergeReceipt.chainDigest !== expectedMergeChain ||
    JSON.stringify(input.mergeReceipt.previousDigests) !==
      JSON.stringify(partitionDigests)
  ) {
    errors.push("Merged execution receipt SHA-256 verification failed");
  }

  const expectedClassPayload = computeClassificationPayloadHash(
    input.classifiedSurvivors,
  );
  const expectedClassChain = sha256Hex(
    `classification|${input.mergeReceipt.chainDigest}|${expectedClassPayload}`,
  );
  if (
    input.classification.previousDigest !== input.mergeReceipt.chainDigest ||
    input.classification.payloadHash !== expectedClassPayload ||
    input.classification.chainDigest !== expectedClassChain
  ) {
    errors.push("Classification chain link SHA-256 verification failed");
  }

  return {
    valid: errors.length === 0,
    errors,
    rootDigest: input.generation.chainDigest,
    finalDigest: input.classification.chainDigest,
  };
}
