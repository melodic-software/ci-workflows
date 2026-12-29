import assert from "node:assert/strict";
import test from "node:test";

import { loadConfigStrict } from "#shared/configuration/index.ts";

import {
  applyValidatedMutantEdit,
  buildClassificationChainLink,
  buildGenerationChainLink,
  buildMergedExecutionReceipt,
  buildPartitionExecutionReceipt,
  classifySurvivingMutants,
  type MutantCandidate,
  normalizeAgentSurvivorTriage,
  normalizeRawMutantCandidates,
  partitionMutantCandidates,
  renderMutationSummaryReport,
  resolveEffectiveMutationSettings,
  validateMutantCandidate,
  verifyMutationChain,
} from "./index.ts";

test("mutant validation, partition planning, SHA-256 chain integrity, and tamper detection work fail-closed", () => {
  const cfg = loadConfigStrict({
    schemaVersion: 1,
    stages: {
      mutationTesting: {
        setupCommand: "npm ci --offline",
        coveringTestCommand: "npm test",
        mutateGlobs: ["src/**/*.ts"],
        excludePaths: ["**/*.test.ts"],
        partitionRules: [
          {
            name: "core",
            paths: ["src/core/**"],
            coveringTestCommand: "npm --prefix src/core test",
          },
        ],
        maxMutantsPerPartition: 1,
      },
    },
  });

  const settings = resolveEffectiveMutationSettings(cfg);
  assert.equal(settings.hasGateThreshold, false);
  assert.equal(settings.setupCommand, "npm ci --offline");

  const fileSource = [
    "export function isPositive(value: number): boolean {",
    "  return value > 0;",
    "}",
  ].join("\n");

  const rawNormalized = normalizeRawMutantCandidates({
    mutants: [
      {
        id: "m-core-1",
        path: "src/core/math.ts",
        line: 2,
        mutator: "RelationalOperator",
        description: "Change > to >=",
        old_string: "return value > 0;",
        new_string: "return value >= 0;",
        in_changed_diff: true,
      },
      {
        id: "m-unsafe",
        path: "../escape.ts",
        line: 1,
        mutator: "ConditionalExpression",
        description: "Traversal",
        old_string: "a",
        new_string: "b",
        in_changed_diff: true,
      },
    ],
  });
  const validCandidate = rawNormalized.mutants[0];
  const unsafeCandidate = rawNormalized.mutants[1];
  assert.ok(validCandidate);
  assert.ok(unsafeCandidate);

  const trackedFiles = new Set(["src/core/math.ts"]);
  const fileContents = { "src/core/math.ts": fileSource };

  assert.equal(
    validateMutantCandidate(validCandidate, {
      trackedFiles,
      fileContents,
      settings,
    }).valid,
    true,
  );
  assert.equal(
    validateMutantCandidate(unsafeCandidate, {
      trackedFiles,
      fileContents,
      settings,
    }).valid,
    false,
  );

  const mutated = applyValidatedMutantEdit(fileSource, validCandidate);
  assert.equal(mutated.applied, true);
  assert.match(mutated.content, />= 0/);

  const validList: MutantCandidate[] = [validCandidate];
  const partitions = partitionMutantCandidates(validList, settings);
  assert.equal(partitions.length, 1);
  assert.equal(partitions[0]?.coveringTestCommand, "npm --prefix src/core test");

  const gen = buildGenerationChainLink({
    baseSha: "1111111111111111111111111111111111111111",
    headSha: "2222222222222222222222222222222222222222",
    mutants: validList,
  });
  const outcomes = [
    {
      mutantId: validCandidate.id,
      path: validCandidate.path,
      line: validCandidate.line,
      mutator: validCandidate.mutator,
      status: "survived" as const,
      exitCode: 0,
      durationMs: 120,
      restored: true,
      inChangedDiff: true,
      replacementPreview: "return value >= 0;",
    },
  ];
  const partReceipt = buildPartitionExecutionReceipt({
    generationDigest: gen.chainDigest,
    partitionIndex: 0,
    partitionId: "core",
    preRunGitDiffClean: true,
    partitionGitDiffClean: true,
    outcomes,
  });
  const mergeReceipt = buildMergedExecutionReceipt({
    partitionReceipts: [partReceipt],
  });

  const agentTriage = normalizeAgentSurvivorTriage({
    triage: [
      {
        mutant_id: "m-core-1",
        disposition: "actionable-gap",
        rationale: "Boundary condition value === 0 is untested.",
        test_recommendation: "Assert isPositive(0) === false.",
      },
    ],
  });
  const classification = classifySurvivingMutants({
    outcomes,
    agentTriage,
    hasCoveringTestCommand: true,
  });
  assert.equal(classification.hasGateThreshold, false);
  assert.equal(classification.actionableGapCount, 1);

  const classifiedSurvivors = classification.diffScopedSurvivors.map((s) => ({
    mutantId: s.mutantId,
    disposition: s.disposition,
  }));
  const classLink = buildClassificationChainLink({
    mergeDigest: mergeReceipt.chainDigest,
    classifiedSurvivors,
  });

  const chain = {
    generation: gen,
    mutants: validList,
    partitionReceipts: [partReceipt],
    mergeReceipt,
    classification: classLink,
    classifiedSurvivors,
  };
  const validVerify = verifyMutationChain(chain);
  assert.equal(validVerify.valid, true, validVerify.errors.join("; "));

  const report = renderMutationSummaryReport({
    classification,
    chainValid: validVerify.valid,
    chainErrors: validVerify.errors,
    chainFinalDigest: validVerify.finalDigest,
    headSha: "2222222222222222222222222222222222222222",
  });
  assert.match(report.cardMarkdown, /<!-- automation-run-mutation-tests -->/);
  assert.match(report.cardMarkdown, /zero numeric % kill-rate gate/);

  const tamperedReceipt = { ...partReceipt, partitionGitDiffClean: false };
  const tamperedVerify = verifyMutationChain({
    ...chain,
    partitionReceipts: [tamperedReceipt],
  });
  assert.equal(tamperedVerify.valid, false);
  assert.ok(tamperedVerify.errors.length >= 2);
  assert.deepEqual(
    [
      { durationMs: 1 },
      { inChangedDiff: false },
      { mutator: "other" },
      { replacementPreview: "return true;" },
    ].map(
      (change) =>
        verifyMutationChain({
          ...chain,
          partitionReceipts: [
            { ...partReceipt, outcomes: outcomes.map((o) => ({ ...o, ...change })) },
          ],
        }).valid,
    ),
    [true, false, false, false],
  );

  const [firstOutcome] = outcomes;
  assert.ok(firstOutcome);
  const unknownOutcome = { ...firstOutcome, mutantId: "x" };
  const { errors: brokenErrors } = verifyMutationChain({
    ...chain,
    generation: { ...gen, mutantCount: 9 },
    expectedPartitionIds: ["core", "extra"],
    partitionReceipts: [
      {
        ...partReceipt,
        previousDigest: "other",
        outcomes: [firstOutcome, { ...firstOutcome, restored: false }, unknownOutcome],
      },
    ],
  });
  assert.deepEqual(brokenErrors.slice(0, 7), [
    `Generation mutant count mismatch: expected 9, got ${validList.length}`,
    'Partition "core" previousDigest does not match generation chainDigest',
    'Partition "core" receipt SHA-256 digest mismatch (tampered execution receipt)',
    `Mutant "${firstOutcome.mutantId}" failed restore check`,
    `Duplicate execution outcome recorded for mutant "${firstOutcome.mutantId}"`,
    'Execution receipt references unknown mutant "x"',
    'Missing execution receipt for partition "extra"',
  ]);

  const emptyMergeReceipt = buildMergedExecutionReceipt({
    partitionReceipts: [],
  });
  const emptyClassLink = buildClassificationChainLink({
    mergeDigest: emptyMergeReceipt.chainDigest,
    classifiedSurvivors: [],
  });
  const missingReceiptVerify = verifyMutationChain({
    generation: gen,
    mutants: validList,
    partitionReceipts: [],
    expectedPartitionIds: ["core"],
    mergeReceipt: emptyMergeReceipt,
    classification: emptyClassLink,
    classifiedSurvivors: [],
  });
  assert.equal(missingReceiptVerify.valid, false);
  assert.ok(
    missingReceiptVerify.errors.some((msg) =>
      msg.includes('Missing execution receipt for partition "core"'),
    ),
  );
  assert.ok(
    missingReceiptVerify.errors.some((msg) =>
      msg.includes('Missing execution outcome for mutant "m-core-1"'),
    ),
  );
});

test("classifySurvivingMutants counts all >25 survivors accurately while renderMutationSummaryReport limits only display rows", () => {
  const outcomes = Array.from({ length: 30 }, (_, index) => ({
    mutantId: `m-${String(index + 1)}`,
    path: "src/math.ts",
    line: index + 1,
    mutator: index < 25 ? "logging" : "ConditionalExpression",
    status: "survived" as const,
    exitCode: 0,
    durationMs: 10,
    restored: true,
    inChangedDiff: true,
    replacementPreview: `preview-${String(index + 1)}`,
  }));

  const classification = classifySurvivingMutants({
    outcomes,
    hasCoveringTestCommand: true,
  });

  assert.equal(classification.diffScopedSurvivors.length, 30);
  assert.equal(classification.equivalentCount, 25);
  assert.equal(classification.actionableGapCount, 5);

  const report = renderMutationSummaryReport({
    classification,
    chainValid: true,
    chainErrors: [],
    chainFinalDigest: "abcdef1234567890",
  });
  assert.match(report.cardMarkdown, /5 actionable gap\(s\)/);
  assert.match(report.cardMarkdown, /Showing 25 of 30 diff survivor\(s\)/);
  assert.doesNotMatch(report.cardMarkdown, /\| m-26 \|/);
  assert.doesNotMatch(report.cardMarkdown, /preview-26/);
});
