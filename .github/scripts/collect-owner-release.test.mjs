import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { sha256Hex } from "#automation-core/runtime";

import {
  reviewStatus,
  withReviewStatuses,
} from "../actions/_review-verdict/review-status-fixture.mjs";
import { executeCommandAsync } from "../actions/run-automation-core/cli.ts";
import { collectOwnerReleaseEvidence } from "./collect-owner-release.mjs";
import { runPrPayloadAction } from "./stage-pr-payloads.mjs";

const HEAD_SHA = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

function setupTrustedStandardsDir(humanId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-release-standards-"));
  const listDir = path.join(dir, "components", "trusted-actors");
  fs.mkdirSync(listDir, { recursive: true });
  fs.writeFileSync(
    path.join(listDir, "trusted-actors.json"),
    JSON.stringify({ version: 1, actors: [{ id: humanId, kind: "human", login: "owner" }] }),
    "utf8",
  );
  return dir;
}

function makePartitionArtifacts(tmpDir) {
  const summaryFile = path.join(tmpDir, "partition-summary.json");
  const outputsDir = path.join(tmpDir, "outputs");
  const otelDir = path.join(tmpDir, "otel");
  fs.mkdirSync(outputsDir, { recursive: true });
  fs.mkdirSync(otelDir, { recursive: true });
  fs.writeFileSync(
    summaryFile,
    JSON.stringify({
      coverage_mode: "full",
      unseen_files: [
        { filename: ".github/workflows/deploy.yml", reason: "git treats it as binary" },
      ],
      partitions: [
        { id: "1", partitionId: "partition-01", requiredFilesReviewed: ["automation.json"] },
      ],
    }),
    "utf8",
  );
  const passVerdict = JSON.stringify({
    head_sha: HEAD_SHA,
    partition_id: "partition-01",
    coverage_mode: "full",
    files_reviewed: ["automation.json"],
    verdict: "pass",
    findings: [],
    summary: "clean",
  });
  fs.writeFileSync(
    path.join(outputsDir, "automation-structured-output-code-review-p1-primary-1.json"),
    passVerdict,
    "utf8",
  );
  fs.writeFileSync(
    path.join(outputsDir, "automation-structured-output-security-review-p1-primary-1.json"),
    passVerdict,
    "utf8",
  );
  return { summaryFile, outputsDir, otelDir };
}

test("end-to-end owner-release collection -> stage-pr-payloads -> reduce-pr-verdicts accepts the label removal by the owner and rejects any other", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-release-e2e-"));
  const standardsDir = setupTrustedStandardsDir(101);
  const { summaryFile, outputsDir, otelDir } = makePartitionArtifacts(tmpDir);
  const prevStandardsDir = process.env.STANDARDS_DIR;

  try {
    process.env.STANDARDS_DIR = standardsDir;
    const evidenceFile = path.join(tmpDir, "owner-release-evidence.json");
    const reducePayloadFile = path.join(tmpDir, "reduce-payload.json");

    const offered = reviewStatus(
      "Waits for a person: see the review, then remove needs-human to release it",
      { writtenAt: "2026-12-25T18:00:00Z" },
    );
    const mockGithub = {
      request: withReviewStatuses(() => [offered]),
      rest: {
        pulls: { listReviews: async () => ({ data: [] }) },
        issues: {
          listComments: async () => ({ data: [] }),
          listEvents: async () => ({ data: [] }),
        },
      },
      paginate: async (fn) => {
        if (fn === mockGithub.rest.pulls.listReviews) {
          return [];
        }
        if (fn === mockGithub.rest.issues.listEvents) {
          return [
            {
              event: "labeled",
              label: { name: "needs-human" },
              created_at: "2026-12-25T10:00:00Z",
            },
            {
              event: "unlabeled",
              label: { name: "needs-human" },
              actor: { id: 101, login: "owner" },
              created_at: "2026-12-25T18:10:00Z",
            },
          ];
        }
        return [
          {
            id: 1,
            user: { id: 999, login: "melodic-automation-lanes[bot]", type: "Bot" },
            body: "<!-- automation-review-pull-request -->\nheld",
            created_at: "2026-12-25T10:00:00Z",
            updated_at: "2026-12-25T18:00:00Z",
          },
        ];
      },
    };

    const collected = await collectOwnerReleaseEvidence({
      github: mockGithub,
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      env: { PR_NUMBER: "23758", HEAD_SHA, OWNER_RELEASE_OUT: evidenceFile },
    });
    assert.equal(collected.collected, true);

    runPrPayloadAction("pr-reduce-payload", {
      REPOSITORY: "melodic-software/ci-workflows",
      PR_NUMBER: "23758",
      HEAD_SHA,
      BASE_REF: "main",
      RISK_TIER: "high",
      RISK_SCORE: "70",
      CTX_RESULT: "success",
      STAGE: "all",
      RUN_CODE: "true",
      RUN_SEC: "true",
      RUN_SPEC: "false",
      SPEC_ENABLED: "false",
      SPEC_SKIP: "true",
      RUN_ATTEMPT: "1",
      SUMMARY_FILE: summaryFile,
      OUTPUTS_DIR: outputsDir,
      OTEL_DIR: otelDir,
      SWITCH_FLAGS: "{}",
      CODE_LEGS: "[]",
      SEC_LEGS: "[]",
      SPEC_LEGS: "[]",
      OWNER_RELEASE_FILE: evidenceFile,
      REDUCE_PAYLOAD: reducePayloadFile,
    });

    const reducedPass = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: reducePayloadFile,
    });
    const parsedPass = JSON.parse(reducedPass.outputs["result-json"]);
    assert.equal(parsedPass.ownerReleased, true);
    assert.equal(parsedPass.pipelineOutcome, "pass");

    const passStickyGithub = {
      ...mockGithub,
      request: withReviewStatuses(() => [
        reviewStatus("Review outcome: pass", { writtenAt: "2026-12-25T18:12:00Z" }),
        offered,
      ]),
      paginate: async (fn) => {
        if (fn === mockGithub.rest.pulls.listReviews) return [];
        if (fn === mockGithub.rest.issues.listEvents) {
          return [
            {
              event: "labeled",
              label: { name: "needs-human" },
              created_at: "2026-12-25T10:00:00Z",
            },
            {
              event: "unlabeled",
              label: { name: "needs-human" },
              actor: { id: 101, login: "owner" },
              created_at: "2026-12-25T18:10:00Z",
            },
          ];
        }
        return [
          {
            id: 1,
            user: { id: 999, login: "melodic-automation-lanes[bot]", type: "Bot" },
            body: "<!-- automation-review-pull-request -->\npassed",
            created_at: "2026-12-25T10:00:00Z",
            updated_at: "2026-12-25T18:12:00Z",
          },
        ];
      },
    };
    const rerunEvidenceFile = path.join(tmpDir, "owner-release-rerun.json");
    const rerunReducePayload = path.join(tmpDir, "reduce-payload-rerun.json");
    await collectOwnerReleaseEvidence({
      github: passStickyGithub,
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      env: { PR_NUMBER: "23758", HEAD_SHA, OWNER_RELEASE_OUT: rerunEvidenceFile },
    });
    runPrPayloadAction("pr-reduce-payload", {
      REPOSITORY: "melodic-software/ci-workflows",
      PR_NUMBER: "23758",
      HEAD_SHA,
      BASE_REF: "main",
      RISK_TIER: "high",
      RISK_SCORE: "70",
      CTX_RESULT: "success",
      STAGE: "all",
      RUN_CODE: "true",
      RUN_SEC: "true",
      RUN_SPEC: "false",
      SPEC_ENABLED: "false",
      SPEC_SKIP: "true",
      RUN_ATTEMPT: "1",
      SUMMARY_FILE: summaryFile,
      OUTPUTS_DIR: outputsDir,
      OTEL_DIR: otelDir,
      SWITCH_FLAGS: "{}",
      CODE_LEGS: "[]",
      SEC_LEGS: "[]",
      SPEC_LEGS: "[]",
      OWNER_RELEASE_FILE: rerunEvidenceFile,
      REDUCE_PAYLOAD: rerunReducePayload,
    });
    const reducedRerun = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: rerunReducePayload,
    });
    const parsedRerun = JSON.parse(reducedRerun.outputs["result-json"]);
    assert.equal(parsedRerun.ownerReleased, true);
    assert.equal(parsedRerun.pipelineOutcome, "pass");

    const otherShaPayload = JSON.parse(fs.readFileSync(reducePayloadFile, "utf8"));
    otherShaPayload.ownerRelease.labelRemoval.heldSha = "b".repeat(40);
    const otherShaFile = path.join(tmpDir, "reduce-payload-other-sha.json");
    fs.writeFileSync(otherShaFile, JSON.stringify(otherShaPayload), "utf8");
    const reducedOtherSha = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: otherShaFile,
    });
    const parsedOtherSha = JSON.parse(reducedOtherSha.outputs["result-json"]);
    assert.equal(parsedOtherSha.ownerReleased, false);
    assert.equal(parsedOtherSha.pipelineOutcome, "hold");

    const preHoldPayload = JSON.parse(fs.readFileSync(reducePayloadFile, "utf8"));
    preHoldPayload.ownerRelease.labelRemoval.removedAt = "2026-12-25T12:00:00Z";
    const preHoldFile = path.join(tmpDir, "reduce-payload-prehold.json");
    fs.writeFileSync(preHoldFile, JSON.stringify(preHoldPayload), "utf8");
    const reducedPreHold = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: preHoldFile,
    });
    const parsedPreHold = JSON.parse(reducedPreHold.outputs["result-json"]);
    assert.equal(parsedPreHold.ownerReleased, false);
    assert.equal(parsedPreHold.pipelineOutcome, "hold");

    const appPostedPayload = JSON.parse(fs.readFileSync(reducePayloadFile, "utf8"));
    appPostedPayload.ownerRelease.labelRemoval.performedViaGithubApp = true;
    const appPostedFile = path.join(tmpDir, "reduce-payload-app.json");
    fs.writeFileSync(appPostedFile, JSON.stringify(appPostedPayload), "utf8");
    const reducedAppPosted = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: appPostedFile,
    });
    const parsedAppPosted = JSON.parse(reducedAppPosted.outputs["result-json"]);
    assert.equal(parsedAppPosted.ownerReleased, false);
    assert.equal(parsedAppPosted.pipelineOutcome, "hold");

    const forgedPayload = JSON.parse(fs.readFileSync(reducePayloadFile, "utf8"));
    forgedPayload.ownerRelease = {
      valid: true,
      matchedSha: HEAD_SHA,
      reason: "forged pre-verified receipt",
    };
    const forgedFile = path.join(tmpDir, "reduce-payload-forged.json");
    fs.writeFileSync(forgedFile, JSON.stringify(forgedPayload), "utf8");
    const reducedForged = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: forgedFile,
    });
    const parsedForged = JSON.parse(reducedForged.outputs["result-json"]);
    assert.equal(parsedForged.ownerReleased, false);
    assert.equal(parsedForged.pipelineOutcome, "hold");
  } finally {
    if (prevStandardsDir === undefined) {
      delete process.env.STANDARDS_DIR;
    } else {
      process.env.STANDARDS_DIR = prevStandardsDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(standardsDir, { recursive: true, force: true });
  }
});

test("the newest hold of the commit status establishes the hold", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-release-questions-"));
  const heldAt = "2026-12-25T10:00:00Z";
  const hold = reviewStatus("Waits for a person: see the review", { runId: 77, writtenAt: heldAt });
  const body = "<!-- automation-review-pull-request -->\nheld";
  const comment = {
    user: { id: 999, login: "melodic-automation-lanes[bot]", type: "Bot" },
    body: `${body}\n\n<!-- automation-review-hold -->\n<!-- automation-review-hold:v1 sha=${HEAD_SHA} label_event=1 -->`,
    created_at: heldAt,
  };
  const removal = {
    event: "unlabeled",
    label: { name: "needs-human" },
    actor: { id: 101, login: "owner" },
    created_at: "2026-12-25T18:10:00Z",
  };
  const collect = async (statuses, comments = [comment]) => {
    const evidenceFile = path.join(tmpDir, "evidence.json");
    const answer = (items) => async () => ({ data: items });
    await collectOwnerReleaseEvidence({
      github: {
        request: withReviewStatuses((sha) => (sha === HEAD_SHA ? statuses : [])),
        rest: {
          pulls: { listReviews: answer([]) },
          issues: { listComments: answer(comments), listEvents: answer([removal]) },
        },
      },
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      env: { PR_NUMBER: "1", HEAD_SHA, OWNER_RELEASE_OUT: evidenceFile },
    });
    return JSON.parse(fs.readFileSync(evidenceFile, "utf8"));
  };
  try {
    const held = { runId: 77, commentDigest: sha256Hex(body) };
    assert.deepEqual(await collect([hold]), { reviews: [], holdCreatedAt: heldAt, held });
    assert.deepEqual(await collect([hold], []), { reviews: [], holdCreatedAt: heldAt });
    const text = "Waits for a person: see the review, then remove needs-human to release it";
    const { labelRemoval } = await collect([reviewStatus(text)]);
    assert.equal(labelRemoval.heldSha, HEAD_SHA);
    for (const statuses of [
      [],
      [reviewStatus("Review outcome: pass"), hold],
      [reviewStatus(hold.description, { login: "someone" })],
    ]) {
      assert.deepEqual(await collect(statuses), { reviews: [] });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
