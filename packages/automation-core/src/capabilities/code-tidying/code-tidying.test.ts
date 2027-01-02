import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { TEXT_RULES } from "../../shared/text-rules/text-rules.fixture.ts";
import {
  detectAdvisoryClones,
  evaluateTidyResult,
  isCloneScanEligiblePath,
  planTidyTargets,
} from "./index.ts";

test("D8 advisory clone sensor detects alpha-normalized duplicates while suppressing fixtures, tests, boilerplate, and short helpers (<10% FP)", () => {
  const realLogicA = `
export function computeRetryWindow(attempts, baseDelayMs, jitterSeed) {
  let delay = baseDelayMs;
  for (let idx = 0; idx < attempts; idx += 1) {
    if (delay > 30000) {
      delay = 30000;
      break;
    }
    const factor = (jitterSeed + idx) % 5;
    if (factor === 0) {
      delay = delay * 2 + 125;
    } else {
      delay = delay * 2 + factor * 50;
    }
  }
  return delay;
}
`;
  const realLogicRenamed = `
export function calcBackoffDelay(retries, initialWaitMs, seedVal) {
  let wait = initialWaitMs;
  for (let step = 0; step < retries; step += 1) {
    if (wait > 60000) {
      wait = 60000;
      break;
    }
    const offset = (seedVal + step) % 7;
    if (offset === 0) {
      wait = wait * 2 + 250;
    } else {
      wait = wait * 2 + offset * 75;
    }
  }
  return wait;
}
`;
  const pureImports = `
import { a } from "./a.ts";
import { b } from "./b.ts";
import { c } from "./c.ts";
import { d } from "./d.ts";
import { e } from "./e.ts";
import { f } from "./f.ts";
import type { Alpha, Beta, Gamma, Delta } from "./types.ts";
`;
  const shortHelper = `export function ok(v) { return v ? 1 : 0; }`;

  const result = detectAdvisoryClones([
    { path: "packages/core/src/retry.ts", content: realLogicA },
    { path: "packages/edge/src/backoff.ts", content: realLogicRenamed },
    { path: "packages/core/src/retry.test.ts", content: realLogicA },
    { path: "fixtures/sample.ts", content: realLogicA },
    { path: "packages/a/imports.ts", content: pureImports },
    { path: "packages/b/imports.ts", content: pureImports },
    { path: "packages/a/short.ts", content: shortHelper },
    { path: "packages/b/short.ts", content: shortHelper },
  ]);

  assert.equal(result.advisoryOnly, true);
  assert.equal(result.blocking, false);
  assert.equal(isCloneScanEligiblePath("packages/core/src/retry.test.ts"), false);
  assert.equal(isCloneScanEligiblePath("fixtures/sample.ts"), false);
  assert.equal(result.filesSkipped, 2);
  assert.equal(result.clones.length, 1);
  assert.equal(result.clones[0]?.leftFile, "packages/core/src/retry.ts");
  assert.equal(result.clones[0]?.rightFile, "packages/edge/src/backoff.ts");
  assert.equal(result.clones[0]?.advisoryOnly, true);
});

test("planTidyTargets generalizes area selection with failure circuit breaker and evaluateTidyResult enforces verification", () => {
  const periodic = planTidyTargets({
    candidateAreas: ["packages/alpha", "packages/beta", "packages/gamma"],
    watermarks: [
      { area: "packages/alpha", failedStreak: 3, lastTidyTimestampIso: "2026-12-01T00:00:00Z" },
      { area: "packages/gamma", failedStreak: 0, lastTidyTimestampIso: "2026-12-02T00:00:00Z" },
      { area: "packages/beta", failedStreak: 0, lastTidyTimestampIso: "2026-12-10T00:00:00Z" },
    ],
    maxAreasPerRun: 2,
  });
  assert.equal(periodic.shouldRun, true);
  assert.deepEqual(periodic.skippedCooldownAreas, ["packages/alpha"]);
  assert.deepEqual(periodic.selectedTargets, ["packages/gamma", "packages/beta"]);

  const input = {
    textRules: TEXT_RULES,
    rawOutput: {
      status: "changes-proposed",
      targets_reviewed: 2,
      files_tidied: ["packages/gamma/src/util.ts"],
      verification_command: "npm test",
      verification_passed: true,
      risk: null,
      summary: "Removed unused export and merged duplicated backoff helper.",
      advisory_clones_addressed: 1,
    },
    hasPatchArtifact: true,
    headSha: "abcdef0123456789abcdef0123456789abcdef01",
    baseBranch: "main",
  };
  for (const risk of [undefined, { door: "trap", rollback: "Revert.", blast_radius: "CI" }]) {
    const silent = evaluateTidyResult({ ...input, rawOutput: { ...input.rawOutput, risk } });
    assert.equal(silent.shouldPublishPatch, true);
    assert.match(silent.prBody, /\*\*Unverified:\*\* The run reported nothing about the risk/u);
  }
  const evaluated = evaluateTidyResult({ ...input, advisoryCloneCount: 1 });
  assert.equal(evaluated.shouldPublishPatch, true);
  assert.ok(evaluated.prBody.split("\n").length <= 40);
  assert.match(evaluated.stickyComment, /<!-- automation-tidy-code -->/);
  const missing = evaluateTidyResult(input);
  assert.equal(missing.shouldPublishPatch, true);
  assert.equal(Object.hasOwn(missing.report.metrics ?? {}, "advisoryClonesHinted"), false);
  assert.doesNotMatch(missing.prBody, /advisory clone hint/u);
  const clean = evaluateTidyResult({ ...input, advisoryCloneCount: 0 });
  assert.equal(clean.report.metrics?.advisoryClonesHinted, 0);
  assert.match(clean.prBody, /0 advisory clone hint/u);

  const manifest = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, "tidy.manifest.json"), "utf8"),
  ) as { maxBytes: number; capability: string };
  assert.equal(manifest.capability, "code-tidying");
  assert.ok(fs.statSync(path.join(import.meta.dirname, "tidy.md")).size <= manifest.maxBytes);
  assert.ok(fs.existsSync(path.join(import.meta.dirname, "tidy.schema.json")));
});
