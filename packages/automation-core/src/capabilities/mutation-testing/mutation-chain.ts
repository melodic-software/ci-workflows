import { sha256Hex } from "#shared/runtime/index.ts";
import type { MutantCandidate } from "./mutant-planner.ts";

export type MutantExecutionStatus =
  "killed" | "survived" | "error" | "timeout" | "equivalent-skip";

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
  readonly expectedPartitionIds?: readonly string[] | undefined;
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

/** Digest of one chain link. `previous` joins the digests with "," when a link has several parents. */
export function computeChainDigest(
  stage: "generation" | "execution" | "merge" | "classification",
  previous: string,
  payloadHash: string,
): string {
  return sha256Hex(`${stage}|${previous}|${payloadHash}`);
}

export function computeGenerationPayloadHash(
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

export function computePartitionPayloadHash(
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

export function computeMergePayloadHash(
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

export function computeClassificationPayloadHash(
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
  const chainDigest = computeChainDigest(
    "generation",
    GENESIS_CHAIN_DIGEST,
    payloadHash,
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
  const chainDigest = computeChainDigest(
    "execution",
    input.generationDigest,
    payloadHash,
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
  const chainDigest = computeChainDigest(
    "merge",
    previousDigests.join(","),
    payloadHash,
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
  const chainDigest = computeChainDigest(
    "classification",
    input.mergeDigest,
    payloadHash,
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
