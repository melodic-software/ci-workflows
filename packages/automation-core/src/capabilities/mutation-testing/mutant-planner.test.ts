import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type MutantCandidate,
  normalizeRawMutantCandidates,
  partitionMutantCandidates,
} from "./mutant-planner.ts";

test("raw mutants get defaults, and entries that are not objects are left out", () => {
  assert.deepEqual(normalizeRawMutantCandidates(["text"]), { mutants: [], harnessProblems: [] });
  const { mutants, harnessProblems } = normalizeRawMutantCandidates({
    mutants: [
      null,
      "text",
      { id: " m-1 ", path: "./src/a.ts", line: 3.7, old_string: "a", newString: "b" },
      { id: " ", mutator: "swap", description: "Swap", inChangedDiff: false },
    ],
    harness_problems: ["problem", 1],
  });
  assert.deepEqual(harnessProblems, ["problem"]);
  assert.equal(mutants.length, 2);
  assert.deepEqual(mutants[0], {
    id: "m-1",
    path: "src/a.ts",
    line: 3,
    mutator: "custom",
    description: "Diff mutant",
    oldString: "a",
    newString: "b",
    inChangedDiff: true,
  });
  assert.match(mutants[1]?.id ?? "", /^m-[0-9a-f]{8}$/);
  assert.deepEqual(
    { ...mutants[1], id: "" },
    {
      id: "",
      path: "",
      line: 0,
      mutator: "swap",
      description: "Swap",
      oldString: "",
      newString: "",
      inChangedDiff: false,
    },
  );
});

test("mutants go to the first rule that matches, up to its limit, in chunks", () => {
  const mutant = (path: string): MutantCandidate => ({
    id: path,
    path,
    line: 1,
    mutator: "custom",
    description: "",
    oldString: "a",
    newString: "b",
    inChangedDiff: true,
  });
  const partitions = partitionMutantCandidates(
    ["a/1.ts", "b/1.ts", "a/2.ts", "a/skip.ts", "a/3.ts", "a/4.ts", "c/1.ts", "c/2.ts"].map(mutant),
    {
      mutateGlobs: [],
      excludePaths: [],
      partitionRules: [
        {
          name: "a",
          paths: ["a/**"],
          excludePaths: ["a/skip.ts"],
          maxMutants: 3,
          setupCommand: "setup a",
        },
        { paths: ["b/**"] },
      ],
      coveringTestCommand: "test all",
      maxMutants: 7,
      maxMutantsPerPartition: 2,
      timeoutMs: 1000,
      hasGateThreshold: false,
    },
  );
  const summary = partitions.map(({ mutants, partitionId, ...rest }) => ({
    id: partitionId.replace(/^rule-[0-9a-f]{6}$/, "rule-hash"),
    mutants: mutants.map(({ id }) => id),
    ...rest,
  }));
  const coveringTestCommand = "test all";
  const setupCommand = "setup a";
  assert.deepEqual(summary, [
    {
      id: "a-1",
      mutants: ["a/1.ts", "a/2.ts"],
      partitionIndex: 0,
      setupCommand,
      coveringTestCommand,
    },
    { id: "a-2", mutants: ["a/3.ts"], partitionIndex: 1, setupCommand, coveringTestCommand },
    { id: "rule-hash", mutants: ["b/1.ts"], partitionIndex: 2, coveringTestCommand },
    { id: "default", mutants: ["a/skip.ts", "c/1.ts"], partitionIndex: 3, coveringTestCommand },
  ]);
});
