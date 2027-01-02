import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { evaluateSemanticClassifierGate } from "#automation-core";

import {
  EVAL_MODES,
  loadValidatedFixtureCollections,
  runPrReviewOutcomeEvals,
} from "./evaluate.mjs";
import { loadRecordedVerdictsFile, SYNTHETIC_HEAD_SHA } from "./verdict-provider.mjs";

function buildRecordedVerdictsMap(headSha = SYNTHETIC_HEAD_SHA) {
  const collections = loadValidatedFixtureCollections();
  const map = {};
  for (const collection of collections) {
    for (const item of collection.cases) {
      map[item.id] = { head_sha: headSha, ...item.simulatedClassifierVerdict };
    }
  }
  return map;
}

test("deterministic mode passes baseline across all validated fixtures", () => {
  assert.deepEqual(EVAL_MODES, ["deterministic", "live"]);
  const { summary, otelRecord } = runPrReviewOutcomeEvals({ mode: "deterministic" });
  assert.equal(summary.mode, "deterministic");
  assert.equal(summary.baselinePass, true);
  assert.equal(summary.recall, 1);
  assert.equal(summary.precision, 1);
  assert.ok(summary.casesEvaluated >= 15);
  assert.equal(otelRecord.resourceSpans[0].scopeSpans[0].spans[0].status.code, 1);
});

test("the gate holds the real visible changes for that reason, and not a real change without one", () => {
  const collections = loadValidatedFixtureCollections();
  const visible = collections.find(({ category }) => category === "visibleChanges").cases;
  assert.deepEqual(
    visible.map(({ sourceRef }) => sourceRef),
    ["automation-console#371", "automation-console#381", "automation-console#383"],
  );
  const judge = ({ simulatedClassifierVerdict: verdict }) =>
    evaluateSemanticClassifierGate({
      repository: "",
      prNumber: 0,
      mode: "enforcing",
      expectedHeadSha: SYNTHETIC_HEAD_SHA,
      rawOutput: { head_sha: SYNTHETIC_HEAD_SHA, ...verdict },
    });
  for (const item of visible) {
    assert.equal(item.simulatedClassifierVerdict.confidence, 0.68, item.id);
    const { status, axis, reason } = judge(item);
    assert.deepEqual([status, axis], ["hold", "none"], item.id);
    assert.match(reason, /^(?:possibly )?visible change/u, item.id);
  }
  const clean = collections
    .flatMap(({ cases }) => cases)
    .find(({ sourceRef }) => sourceRef === "automation-console#382");
  assert.equal(judge(clean).status, "pass");
});

test("live mode scores recorded verdicts from JSON and JSONL files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-review-evals-"));
  try {
    const map = buildRecordedVerdictsMap();
    const jsonPath = path.join(tmpDir, "verdicts.json");
    fs.writeFileSync(jsonPath, JSON.stringify(map), "utf8");
    const jsonRun = runPrReviewOutcomeEvals({ mode: "live", verdictsFile: jsonPath });
    assert.equal(jsonRun.summary.mode, "live");
    assert.equal(jsonRun.summary.baselinePass, true);
    assert.equal(jsonRun.summary.recall, 1);
    assert.equal(jsonRun.summary.precision, 1);

    const jsonlPath = path.join(tmpDir, "verdicts.jsonl");
    const lines = Object.entries(map).map(([caseId, verdict]) =>
      JSON.stringify({ caseId, verdict }),
    );
    fs.writeFileSync(jsonlPath, `${lines.join("\n")}\n`, "utf8");
    const loaded = loadRecordedVerdictsFile(jsonlPath);
    assert.equal(Object.keys(loaded).length, Object.keys(map).length);
    const jsonlRun = runPrReviewOutcomeEvals({ mode: "live", verdictsFile: jsonlPath });
    assert.equal(jsonlRun.summary.baselinePass, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("live mode fails closed on missing or SHA-mismatched verdicts", () => {
  const map = buildRecordedVerdictsMap();
  const cleanId = loadValidatedFixtureCollections().find((c) => c.category === "cleanControls")
    .cases[0].id;
  map[cleanId] = { ...map[cleanId], head_sha: "f".repeat(40) };

  const { summary } = runPrReviewOutcomeEvals({ mode: "live", verdictsByCaseId: map });
  assert.equal(summary.baselinePass, false);
  assert.equal(summary.falsePositives, 1);
  assert.equal(summary.failures[0].id, cleanId);
});

test("live mode rejects missing positive verdicts instead of crediting fail-closed holds as true positives", () => {
  const cleanOnly = {};
  const collections = loadValidatedFixtureCollections();
  for (const collection of collections) {
    if (collection.category !== "cleanControls") continue;
    for (const item of collection.cases) {
      cleanOnly[item.id] = { head_sha: SYNTHETIC_HEAD_SHA, ...item.simulatedClassifierVerdict };
    }
  }
  const { summary } = runPrReviewOutcomeEvals({ mode: "live", verdictsByCaseId: cleanOnly });
  assert.equal(summary.baselinePass, false);
  assert.equal(summary.truePositives, 0);
  assert.ok(summary.falseNegatives > 0);
  assert.equal(summary.failures.length, summary.falseNegatives);
});

test("live mode rejects invocation without verdicts source", () => {
  assert.throws(
    () => runPrReviewOutcomeEvals({ mode: "live" }),
    /requires verdictProvider, verdictsByCaseId, or --verdicts-file/u,
  );
});
