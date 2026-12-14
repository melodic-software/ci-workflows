import { sha256Hex } from "#shared/runtime/index.ts";
import {
  computeClassificationPayloadHash,
  computeGenerationPayloadHash,
  computeMergePayloadHash,
  computePartitionPayloadHash,
  GENESIS_CHAIN_DIGEST,
  type MutationChainVerificationInput,
  type MutationChainVerificationResult,
} from "./mutation-chain.ts";

function verifyPartitionsAndOutcomes(
  input: MutationChainVerificationInput,
  errors: string[],
): void {
  const knownMutantIds = new Set(input.mutants.map((m) => m.id));
  const seenOutcomes = new Set<string>();
  const seenPartitions = new Set<string>();
  const expectedGenDigest = input.generation.chainDigest;

  if (input.mutants.length !== input.generation.mutantCount) {
    errors.push(
      `Generation mutant count mismatch: expected ${input.generation.mutantCount}, got ${input.mutants.length}`,
    );
  }

  for (const receipt of input.partitionReceipts) {
    seenPartitions.add(receipt.partitionId);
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

  for (const expectedPartitionId of input.expectedPartitionIds ?? []) {
    if (!seenPartitions.has(expectedPartitionId)) {
      errors.push(
        `Missing execution receipt for partition "${expectedPartitionId}"`,
      );
    }
  }

  for (const mutant of input.mutants) {
    if (!seenOutcomes.has(mutant.id)) {
      errors.push(`Missing execution outcome for mutant "${mutant.id}"`);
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
