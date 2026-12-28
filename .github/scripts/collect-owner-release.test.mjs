import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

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
    JSON.stringify({
      version: 1,
      actors: [{ id: humanId, kind: "human", login: "owner" }],
    }),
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

test("end-to-end owner-release collection -> stage-pr-payloads -> reduce-pr-verdicts clears HOLD_PATH_FLOOR for unedited owner receipt and rejects edited/forged receipts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-release-e2e-"));
  const standardsDir = setupTrustedStandardsDir(101);
  const { summaryFile, outputsDir, otelDir } = makePartitionArtifacts(tmpDir);
  const prevStandardsDir = process.env.STANDARDS_DIR;

  try {
    process.env.STANDARDS_DIR = standardsDir;
    const evidenceFile = path.join(tmpDir, "owner-release-evidence.json");
    const reducePayloadFile = path.join(tmpDir, "reduce-payload.json");

    const mockGithub = {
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
          ];
        }
        return [
          {
            id: 1,
            user: { id: 999, login: "melodic-automation-lanes[bot]", type: "Bot" },
            body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${HEAD_SHA} outcome=hold -->`,
            created_at: "2026-12-25T10:00:00Z",
            updated_at: "2026-12-25T18:00:00Z",
          },
          {
            id: 2,
            user: { id: 101, login: "owner", type: "User" },
            body: `/release-hold ${HEAD_SHA}`,
            created_at: "2026-12-25T18:10:00Z",
            updated_at: "2026-12-25T18:10:00Z",
            performed_via_github_app: null,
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
      RISK_ESC: "true",
      RISK_ESC_REASONS: JSON.stringify(["matched HOLD_PATH_FLOOR (automation.json)"]),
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
    assert.equal(parsedPass.verifyHold, false);
    assert.equal(parsedPass.pipelineOutcome, "pass");

    const passStickyGithub = {
      ...mockGithub,
      paginate: async (fn) => {
        if (fn === mockGithub.rest.pulls.listReviews) return [];
        if (fn === mockGithub.rest.issues.listEvents) {
          return [
            {
              event: "labeled",
              label: { name: "needs-human" },
              created_at: "2026-12-25T10:00:00Z",
            },
          ];
        }
        return [
          {
            id: 1,
            user: { id: 999, login: "melodic-automation-lanes[bot]", type: "Bot" },
            body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${HEAD_SHA} outcome=pass -->`,
            created_at: "2026-12-25T10:00:00Z",
            updated_at: "2026-12-25T18:12:00Z",
          },
          {
            id: 2,
            user: { id: 101, login: "owner", type: "User" },
            body: `/release-hold ${HEAD_SHA}`,
            created_at: "2026-12-25T18:10:00Z",
            updated_at: "2026-12-25T18:10:00Z",
            performed_via_github_app: null,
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
      RISK_ESC: "true",
      RISK_ESC_REASONS: JSON.stringify(["matched HOLD_PATH_FLOOR (automation.json)"]),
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
    assert.equal(parsedRerun.verifyHold, false);
    assert.equal(parsedRerun.pipelineOutcome, "pass");

    const editedPayload = JSON.parse(fs.readFileSync(reducePayloadFile, "utf8"));
    editedPayload.ownerRelease.comments[1].updatedAt = "2026-12-25T18:15:00Z";
    const editedFile = path.join(tmpDir, "reduce-payload-edited.json");
    fs.writeFileSync(editedFile, JSON.stringify(editedPayload), "utf8");
    const reducedEdited = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: editedFile,
    });
    const parsedEdited = JSON.parse(reducedEdited.outputs["result-json"]);
    assert.equal(parsedEdited.verifyHold, true);
    assert.equal(parsedEdited.pipelineOutcome, "hold");

    const preHoldPayload = JSON.parse(fs.readFileSync(reducePayloadFile, "utf8"));
    preHoldPayload.ownerRelease.comments[1].createdAt = "2026-12-25T12:00:00Z";
    preHoldPayload.ownerRelease.comments[1].updatedAt = "2026-12-25T12:00:00Z";
    const preHoldFile = path.join(tmpDir, "reduce-payload-prehold.json");
    fs.writeFileSync(preHoldFile, JSON.stringify(preHoldPayload), "utf8");
    const reducedPreHold = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: preHoldFile,
    });
    const parsedPreHold = JSON.parse(reducedPreHold.outputs["result-json"]);
    assert.equal(parsedPreHold.verifyHold, true);
    assert.equal(parsedPreHold.pipelineOutcome, "hold");

    const appPostedPayload = JSON.parse(fs.readFileSync(reducePayloadFile, "utf8"));
    appPostedPayload.ownerRelease.comments[1].performedViaGithubApp = true;
    const appPostedFile = path.join(tmpDir, "reduce-payload-app.json");
    fs.writeFileSync(appPostedFile, JSON.stringify(appPostedPayload), "utf8");
    const reducedAppPosted = await executeCommandAsync({
      command: "reduce-pr-verdicts",
      payloadFile: appPostedFile,
    });
    const parsedAppPosted = JSON.parse(reducedAppPosted.outputs["result-json"]);
    assert.equal(parsedAppPosted.verifyHold, true);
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
    assert.equal(parsedForged.verifyHold, true);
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

test("only the trusted verdict header establishes the hold timestamp", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-release-questions-"));
  const heldComment = (verdicts, { sha = HEAD_SHA, type = "Bot", outcome = "hold" } = {}) => ({
    user: { id: 999, login: "melodic-automation-lanes[bot]", type },
    body: `<!-- automation-review-pull-request -->\n<!-- automation-review-pull-request:v1 sha=${sha} outcome=${outcome} ${verdicts} -->`,
    created_at: "2026-12-25T10:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
  });
  const collect = async (comments) => {
    const evidenceFile = path.join(tmpDir, "evidence.json");
    const read = async () => ({ data: [] });
    const github = {
      rest: { pulls: { listReviews: read }, issues: { listComments: read, listEvents: read } },
      paginate: async (fn) => (fn === github.rest.issues.listComments ? comments : []),
    };
    github.rest.issues.listComments = async () => ({ data: comments });
    await collectOwnerReleaseEvidence({
      github,
      context: { repo: { owner: "melodic-software", repo: "ci-workflows" } },
      env: { PR_NUMBER: "1", HEAD_SHA, OWNER_RELEASE_OUT: evidenceFile },
    });
    return JSON.parse(fs.readFileSync(evidenceFile, "utf8")).holdCreatedAt;
  };
  const asksSecurity = "code=pass security=escalate";
  try {
    const other = heldComment(asksSecurity, { sha: "b".repeat(40) });
    other.body += `\n<!-- automation-review-hold:v1 sha=${HEAD_SHA} label_event=1 -->`;
    assert.equal(await collect([other]), undefined);
    const valid = heldComment(asksSecurity);
    assert.equal(await collect([valid]), valid.updated_at);
    assert.equal(await collect([heldComment(asksSecurity, { type: "User" })]), undefined);
    const passed = heldComment(asksSecurity, { outcome: "pass" });
    passed.body += "\noutcome=hold";
    assert.equal(await collect([passed]), undefined);
    assert.equal(await collect([heldComment(`sha=${HEAD_SHA}`)]), undefined);
    assert.equal(await collect([]), undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
