import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { runPublishAiReviewStatus } from "./run.mjs";

const require = createRequire(import.meta.url);
const { parseWorkflow } = require("../../scripts/workflow-yaml.cjs");

const ACTION_DIR = import.meta.dirname;
const SHA_HEAD = "a".repeat(40);
const SHA_NEXT = "b".repeat(40);
const SHA_MG = "c".repeat(40);

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "publish-ai-review-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readGithubOutputs(filePath) {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  const out = {};
  for (const line of raw.split(/\r?\n/u)) {
    const idx = line.indexOf("=");
    if (idx !== -1) {
      out[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  return out;
}

function createMockFetch({
  status = 201,
  responseBody = { id: 42, url: "https://api.github.com/status/42" },
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: JSON.parse(init.body),
    });
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return responseBody;
      },
      async text() {
        return typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody);
      },
    };
  };
  return { fetchImpl, calls };
}

describe("publish-ai-review-status action.yml contract", () => {
  test("stays within maxActionInputs <= 7, maxInlineRunLines <= 3, zeroWorkflowComments, zero external actions", () => {
    const actionYamlPath = path.join(ACTION_DIR, "action.yml");
    const raw = fs.readFileSync(actionYamlPath, "utf8");
    const lines = raw.split(/\r?\n/u);
    const commentLines = lines.filter((line) => /^\s*#/u.test(line));
    assert.deepEqual(commentLines, [], "action.yml must contain zero YAML comments");

    const doc = parseWorkflow(raw);
    const inputNames = Object.keys(doc.inputs ?? {});
    assert.ok(inputNames.length <= 7, `expected <= 7 inputs, got ${inputNames.length}`);
    for (const name of inputNames) {
      assert.ok(
        typeof doc.inputs[name]?.description === "string" &&
          doc.inputs[name].description.trim().length > 0,
        `input '${name}' must carry a description`,
      );
    }

    assert.equal(doc.runs?.using, "composite");
    const steps = doc.runs?.steps ?? [];
    assert.equal(steps.length, 1);
    for (const step of steps) {
      assert.equal(step.uses, undefined, "action must reference zero external actions");
      assert.equal(step.shell, "bash");
      const runLines = String(step.run ?? "")
        .trim()
        .split(/\r?\n/u);
      assert.ok(runLines.length <= 3, `inline run must stay <= 3 lines, got ${runLines.length}`);
    }
  });
});

describe("publish-ai-review-status contract tests across all 10 edge cases", () => {
  test("publishes passing AI Review status via GitHub Statuses API and writes GITHUB_OUTPUT", async (t) => {
    const dir = makeTempDir(t);
    const outputFile = path.join(dir, "github-output");
    fs.writeFileSync(outputFile, "");
    const { fetchImpl, calls } = createMockFetch();

    const result = await runPublishAiReviewStatus({
      env: {
        GH_TOKEN: "ghs_test_token",
        GITHUB_REPOSITORY: "melodic-software/pr-pipeline-sandbox",
        GITHUB_API_URL: "https://api.github.com",
        GITHUB_OUTPUT: outputFile,
        INPUT_HEAD_SHA: SHA_HEAD,
        INPUT_CONTEXT: "AI Review",
        INPUT_TARGET_URL: "https://github.com/melodic-software/pr-pipeline-sandbox/actions/runs/99",
        INPUT_PAYLOAD_JSON: JSON.stringify({
          isSameRepo: true,
          securitySensitive: false,
          pipelineOutcome: "pass",
          policyTier: "allow-with-digest",
          stages: {
            code: { verdict: "pass" },
            security: { verdict: "skip", skipKind: "intentional-policy", skipReason: "docs-only" },
            spec: { verdict: "skip", skipKind: "stage-disabled", blocking: false },
          },
        }),
      },
      fetchImpl,
    });

    assert.equal(result.decision.action, "publish");
    assert.equal(result.decision.state, "success");
    assert.equal(result.decision.reasonCode, "allow-with-digest");
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      `https://api.github.com/repos/melodic-software/pr-pipeline-sandbox/statuses/${SHA_HEAD}`,
    );
    assert.equal(calls[0].body.state, "success");
    assert.equal(calls[0].body.context, "AI Review");
    assert.equal(
      calls[0].body.target_url,
      "https://github.com/melodic-software/pr-pipeline-sandbox/actions/runs/99",
    );

    const written = readGithubOutputs(outputFile);
    assert.equal(written.action, "publish");
    assert.equal(written.state, "success");
    assert.equal(written["reason-code"], "allow-with-digest");
    assert.deepEqual(JSON.parse(written["published-shas"]), [SHA_HEAD]);
  });

  test("reads payload from payload-file and handles hold-critical -> owner-release -> success", async (t) => {
    const dir = makeTempDir(t);
    const payloadFile = path.join(dir, "payload.json");
    const { fetchImpl, calls } = createMockFetch();

    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        headSha: SHA_HEAD,
        isSameRepo: true,
        policyTier: "hold-critical",
        mergeRiskHold: true,
        stages: {
          code: { verdict: "pass" },
          security: { verdict: "pass" },
        },
      }),
    );

    const held = await runPublishAiReviewStatus({
      env: {
        GH_TOKEN: "ghs_test_token",
        GITHUB_REPOSITORY: "melodic-software/ci-workflows",
        INPUT_PAYLOAD_FILE: payloadFile,
      },
      fetchImpl,
    });
    assert.equal(held.decision.state, "failure");
    assert.equal(held.decision.reasonCode, "hold-critical");
    assert.equal(calls[0].body.state, "failure");

    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        headSha: SHA_HEAD,
        isSameRepo: true,
        policyTier: "hold-critical",
        mergeRiskHold: true,
        ownerRelease: {
          valid: true,
          source: "owner-release-command",
          actorLogin: "kyle-sexton",
          matchedSha: SHA_HEAD,
          reason: "released by owner",
        },
        stages: {
          code: { verdict: "pass" },
          security: { verdict: "pass" },
        },
      }),
    );

    const released = await runPublishAiReviewStatus({
      env: {
        GH_TOKEN: "ghs_test_token",
        GITHUB_REPOSITORY: "melodic-software/ci-workflows",
        INPUT_PAYLOAD_FILE: payloadFile,
      },
      fetchImpl,
    });
    assert.equal(released.decision.state, "success");
    assert.equal(released.decision.reasonCode, "owner-release-cleared");
    assert.equal(calls[1].body.state, "success");
  });

  test("skips API call completely for forks/untrusted authors, drafts, partial single-stage reviews, and dryRun", async () => {
    const cases = [
      {
        name: "fork PR",
        payload: { headSha: SHA_HEAD, isSameRepo: false, pipelineOutcome: "pass" },
        expectedCode: "untrusted-fork-or-author",
      },
      {
        name: "draft PR",
        payload: { headSha: SHA_HEAD, isSameRepo: true, isDraft: true, pipelineOutcome: "pass" },
        expectedCode: "draft-pr",
      },
      {
        name: "superseded unblock commit",
        payload: {
          headSha: SHA_HEAD,
          supersededByHeadSha: SHA_NEXT,
          isSameRepo: true,
          pipelineOutcome: "pass",
        },
        expectedCode: "head-sha-superseded",
      },
      {
        name: "single-stage manual review",
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          requestedStage: "security-review",
          pipelineOutcome: "pass",
        },
        expectedCode: "partial-single-stage-review",
      },
    ];

    for (const entry of cases) {
      const { fetchImpl, calls } = createMockFetch();
      const res = await runPublishAiReviewStatus({
        env: {
          GITHUB_REPOSITORY: "melodic-software/ci-workflows",
          INPUT_PAYLOAD_JSON: JSON.stringify(entry.payload),
        },
        fetchImpl,
      });
      assert.equal(res.decision.action, "skip", entry.name);
      assert.equal(res.decision.reasonCode, entry.expectedCode, entry.name);
      assert.equal(calls.length, 0, `${entry.name} must not call GitHub API`);
    }

    const { fetchImpl, calls } = createMockFetch();
    const dry = await runPublishAiReviewStatus({
      env: {
        GITHUB_REPOSITORY: "melodic-software/ci-workflows",
        INPUT_PAYLOAD_JSON: JSON.stringify({
          headSha: SHA_HEAD,
          isSameRepo: true,
          dryRun: true,
          stages: { code: { verdict: "pass" }, security: { verdict: "pass" } },
        }),
      },
      fetchImpl,
    });
    assert.equal(dry.decision.action, "publish");
    assert.equal(dry.decision.state, "success");
    assert.equal(calls.length, 0);
  });

  test("publishes expected states for exempt bots, dependabot, retargeted PR, outage, retry, and merge_group", async () => {
    const scenarios = [
      {
        name: "unverified exempt bot fails closed",
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          exemptBot: {
            candidate: true,
            rawLogin: "melodic-release[bot]",
            exemptBotVerified: false,
          },
        },
        state: "failure",
        code: "exempt-bot-unverified",
        targetSha: SHA_HEAD,
      },
      {
        name: "verified exempt bot succeeds",
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          exemptBot: { candidate: true, botKind: "release-bot", exemptBotVerified: true },
        },
        state: "success",
        code: "exempt-bot-verified",
        targetSha: SHA_HEAD,
      },
      {
        name: "dependabot daily limit critical fails closed",
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          securitySensitive: true,
          dependabot: { isDependabot: true, commitsVerified: true, outcome: "daily-limit-reached" },
        },
        state: "failure",
        code: "dependabot-daily-limit-critical",
        targetSha: SHA_HEAD,
      },
      {
        name: "retargeted PR publishes pending",
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          reviewedBaseRef: "dev",
          currentBaseRef: "main",
          stages: { code: { verdict: "pass" }, security: { verdict: "pass" } },
        },
        state: "pending",
        code: "base-ref-retargeted",
        targetSha: SHA_HEAD,
      },
      {
        name: "outage on non-critical fails open",
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          policyTier: "allow",
          securitySensitive: false,
          degradation: { kind: "service-outage" },
          stages: {
            code: { verdict: "skip", skipKind: "degraded" },
            security: { verdict: "skip", skipKind: "degraded" },
          },
        },
        state: "success",
        code: "degraded-non-critical-fail-open",
        targetSha: SHA_HEAD,
      },
      {
        name: "merge_group propagates verified PR status onto mergeGroupHeadSha",
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          triggerKind: "merge-group",
          mergeGroup: {
            headSha: SHA_MG,
            verifiedPrHeadSha: SHA_HEAD,
            verifiedPrStatusState: "success",
          },
        },
        state: "success",
        code: "merge-group-propagated",
        targetSha: SHA_MG,
      },
      {
        name: "idempotent retry after prior post failure succeeds on same headSha",
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          triggerKind: "status-retry",
          priorStatusAttemptFailed: true,
          stages: { code: { verdict: "pass" }, security: { verdict: "pass" } },
        },
        state: "success",
        code: "review-passed",
        targetSha: SHA_HEAD,
      },
    ];

    for (const scenario of scenarios) {
      const { fetchImpl, calls } = createMockFetch();
      const res = await runPublishAiReviewStatus({
        env: {
          GH_TOKEN: "ghs_test_token",
          GITHUB_REPOSITORY: "melodic-software/ci-workflows",
          INPUT_PAYLOAD_JSON: JSON.stringify(scenario.payload),
        },
        fetchImpl,
      });
      assert.equal(res.decision.state, scenario.state, scenario.name);
      assert.equal(res.decision.reasonCode, scenario.code, scenario.name);
      assert.equal(calls.length, 1, scenario.name);
      assert.ok(calls[0].url.endsWith(`/statuses/${scenario.targetSha}`), scenario.name);
    }
  });

  test("propagates HTTP errors cleanly without leaking token", async () => {
    const { fetchImpl } = createMockFetch({
      status: 403,
      responseBody: { message: "Resource not accessible by integration" },
    });
    await assert.rejects(
      () =>
        runPublishAiReviewStatus({
          env: {
            GH_TOKEN: "ghs_super_secret_token_value",
            GITHUB_REPOSITORY: "melodic-software/ci-workflows",
            INPUT_PAYLOAD_JSON: JSON.stringify({
              headSha: SHA_HEAD,
              isSameRepo: true,
              stages: { code: { verdict: "pass" }, security: { verdict: "pass" } },
            }),
          },
          fetchImpl,
        }),
      (error) => {
        assert.match(error.message, /403/u);
        assert.doesNotMatch(error.message, /ghs_super_secret_token_value/u);
        return true;
      },
    );
  });

  test("rejects string-boolean payload flags, invalid enums, and control chars in context", async () => {
    const { fetchImpl } = createMockFetch();
    const invalidPayloads = [
      {
        payload: { headSha: SHA_HEAD, isSameRepo: "false" },
        pattern: /isSameRepo must be a boolean/u,
      },
      {
        payload: { headSha: SHA_HEAD, isSameRepo: true, criticalPath: "true" },
        pattern: /criticalPath must be a boolean/u,
      },
      {
        payload: { headSha: SHA_HEAD, isSameRepo: true, retargetedWithoutReview: "false" },
        pattern: /retargetedWithoutReview must be a boolean/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          exemptBot: { candidate: "true", exemptBotVerified: true },
        },
        pattern: /exemptBot\.candidate must be a boolean/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          exemptBot: { candidate: true, exemptBotVerified: "true" },
        },
        pattern: /exemptBot\.exemptBotVerified must be a boolean/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          stages: {
            code: { verdict: "pass" },
            security: { verdict: "pass" },
            spec: { verdict: "fail", blocking: "true" },
          },
        },
        pattern: /stages\.spec\.blocking must be a boolean/u,
      },
      {
        payload: { headSha: SHA_HEAD, isSameRepo: true, policyTier: "hold_critical" },
        pattern: /policyTier has unsupported value/u,
      },
      {
        payload: { headSha: SHA_HEAD, isSameRepo: true, pipelineOutcome: "cancelled" },
        pattern: /pipelineOutcome has unsupported value/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          degradation: { kind: "unknown-outage" },
        },
        pattern: /degradation\.kind has unsupported value/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          dependabot: { isDependabot: true, outcome: "unknown-outcome" },
        },
        pattern: /dependabot\.outcome has unsupported value/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          mergeGroup: {
            headSha: SHA_MG,
            verifiedPrHeadSha: SHA_HEAD,
            verifiedPrStatusState: "unknown",
          },
        },
        pattern: /mergeGroup\.verifiedPrStatusState has unsupported value/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          config: { context: "AI Review\nEOF\nstate=success" },
        },
        pattern: /control characters/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          stages: null,
        },
        pattern: /stages must be a JSON object/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          requestedStage: "unknown-stage",
        },
        pattern: /requestedStage has unsupported value/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          config: { holdState: "success" },
        },
        pattern: /config\.holdState has unsupported value/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          config: { nonCriticalPathDegradedPolicy: "fail_closed" },
        },
        pattern: /config\.nonCriticalPathDegradedPolicy has unsupported value/u,
      },
      {
        payload: {
          headSha: SHA_HEAD,
          isSameRepo: true,
          stages: { code: { verdict: "pass" }, security: { verdict: "fail", blocking: false } },
        },
        pattern: /stages\.security\.blocking cannot be false/u,
      },
    ];

    for (const entry of invalidPayloads) {
      await assert.rejects(
        () =>
          runPublishAiReviewStatus({
            env: {
              GITHUB_REPOSITORY: "melodic-software/ci-workflows",
              INPUT_PAYLOAD_JSON: JSON.stringify(entry.payload),
            },
            fetchImpl,
          }),
        entry.pattern,
      );
    }

    const { fetchImpl: ctxFetch, calls } = createMockFetch();
    const res = await runPublishAiReviewStatus({
      env: {
        GH_TOKEN: "ghs_test_token",
        GITHUB_REPOSITORY: "melodic-software/ci-workflows",
        INPUT_CONTEXT: "",
        INPUT_PAYLOAD_JSON: JSON.stringify({
          headSha: SHA_HEAD,
          isSameRepo: true,
          stages: { code: { verdict: "pass" }, security: { verdict: "pass" } },
          config: { context: "Custom Review Gate" },
        }),
      },
      fetchImpl: ctxFetch,
    });
    assert.equal(res.decision.context, "Custom Review Gate");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.context, "Custom Review Gate");
  });
});
