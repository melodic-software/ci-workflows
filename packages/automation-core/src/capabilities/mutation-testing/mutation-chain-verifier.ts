import {
  computeChainDigest,
  computeClassificationPayloadHash,
  computeGenerationPayloadHash,
  computeMergePayloadHash,
  computePartitionPayloadHash,
  GENESIS_CHAIN_DIGEST,
  type MutationChainVerificationInput,
  type MutationChainVerificationResult,
} from "./mutation-chain.ts";

type PartitionReceipt = MutationChainVerificationInput["partitionReceipts"][number];

function verifyReceipt(receipt: PartitionReceipt, generationDigest: string): readonly string[] {
  const errors: string[] = [];
  if (receipt.previousDigest !== generationDigest) {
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
  const expectedChain = computeChainDigest("execution", receipt.previousDigest, expectedPayload);
  if (receipt.payloadHash !== expectedPayload || receipt.chainDigest !== expectedChain) {
    errors.push(
      `Partition "${receipt.partitionId}" receipt SHA-256 digest mismatch (tampered execution receipt)`,
    );
  }
  return errors;
}

function verifyOutcomes(
  outcomes: PartitionReceipt["outcomes"],
  knownMutantIds: ReadonlySet<string>,
  seenOutcomes: Set<string>,
): readonly string[] {
  const errors: string[] = [];
  for (const { mutantId, restored } of outcomes) {
    if (!restored) {
      errors.push(`Mutant "${mutantId}" failed restore check`);
    }
    if (!knownMutantIds.has(mutantId)) {
      errors.push(`Execution receipt references unknown mutant "${mutantId}"`);
    }
    if (seenOutcomes.has(mutantId)) {
      errors.push(`Duplicate execution outcome recorded for mutant "${mutantId}"`);
    }
    seenOutcomes.add(mutantId);
  }
  return errors;
}

function verifyPartitionsAndOutcomes(
  input: MutationChainVerificationInput,
  errors: string[],
): void {
  const { generation, mutants, partitionReceipts } = input;
  if (mutants.length !== generation.mutantCount) {
    errors.push(
      `Generation mutant count mismatch: expected ${generation.mutantCount}, got ${mutants.length}`,
    );
  }

  const mutantIds = new Set(mutants.map(({ id }) => id));
  const seenOutcomes = new Set<string>();
  for (const receipt of partitionReceipts) {
    errors.push(
      ...verifyReceipt(receipt, generation.chainDigest),
      ...verifyOutcomes(receipt.outcomes, mutantIds, seenOutcomes),
    );
  }

  const seenPartitions = new Set(partitionReceipts.map(({ partitionId }) => partitionId));
  const expectedPartitions = input.expectedPartitionIds ?? [];
  const missingPartitions = expectedPartitions.filter((id) => !seenPartitions.has(id));
  const missingOutcomes = mutants.filter(({ id }) => !seenOutcomes.has(id));
  errors.push(
    ...missingPartitions.map((id) => `Missing execution receipt for partition "${id}"`),
    ...missingOutcomes.map(({ id }) => `Missing execution outcome for mutant "${id}"`),
  );
}

export function verifyMutationChain(
  input: MutationChainVerificationInput,
): MutationChainVerificationResult {
  const errors: string[] = [];
  const expectedGenPayload = computeGenerationPayloadHash(
    input.generation.baseSha,
    input.generation.headSha,
    input.mutants,
  );
  const expectedGenChain = computeChainDigest(
    "generation",
    GENESIS_CHAIN_DIGEST,
    expectedGenPayload,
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
  const expectedMergePayload = computeMergePayloadHash(partitionDigests, input.mergeReceipt);
  const expectedMergeChain = computeChainDigest(
    "merge",
    partitionDigests.join(","),
    expectedMergePayload,
  );
  if (
    !input.mergeReceipt.allPartitionsGitDiffClean ||
    input.mergeReceipt.payloadHash !== expectedMergePayload ||
    input.mergeReceipt.chainDigest !== expectedMergeChain ||
    JSON.stringify(input.mergeReceipt.previousDigests) !== JSON.stringify(partitionDigests)
  ) {
    errors.push("Merged execution receipt SHA-256 verification failed");
  }

  const expectedClassPayload = computeClassificationPayloadHash(input.classifiedSurvivors);
  const expectedClassChain = computeChainDigest(
    "classification",
    input.mergeReceipt.chainDigest,
    expectedClassPayload,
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
