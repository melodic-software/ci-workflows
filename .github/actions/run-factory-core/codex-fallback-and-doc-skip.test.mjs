import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
  CODEX_CODE_REQUEST_MARKER_PREFIX,
  CODEX_SECURITY_REQUEST_MARKER_PREFIX,
} from "../../../packages/factory-core/src/index.mjs";
import { executeCommand, executeCommandAsync } from "./cli.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const SHA_A = "a".repeat(40);
const CODEX_BOT_ID = CODEX_BOT_USER_ID;

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-codex-"));
}

test("partition-pr-diff + score-merge-risk enforces fail-closed docs-only-low-risk skip including executable bits", () => {
  const dir = makeTempDir();
  try {
    const rawDoc = path.join(dir, "raw-doc.bin");
    const numstatDoc = path.join(dir, "numstat-doc.bin");
    const patchDoc = path.join(dir, "doc.patch");
    const riskDoc = path.join(dir, "risk-doc.json");
    writeFileSync(rawDoc, ":100644 100644 1111 2222 M\0docs/guide.md\0");
    writeFileSync(numstatDoc, "4\t1\tdocs/guide.md\0");
    writeFileSync(
      patchDoc,
      "diff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1,1 +1,2 @@\n+hello\n",
    );
    const partPayload = path.join(dir, "part-doc.json");
    writeFileSync(
      partPayload,
      JSON.stringify({
        rawFile: rawDoc,
        numstatFile: numstatDoc,
        patchFile: patchDoc,
        prNumber: 201,
        headSha: SHA_A,
        riskInputOutFile: riskDoc,
      }),
    );
    executeCommand({
      command: "partition-pr-diff",
      workspaceDir: dir,
      payloadFile: partPayload,
    });
    const docScore = executeCommand({
      command: "score-merge-risk",
      workspaceDir: dir,
      payloadFile: riskDoc,
    });
    assert.equal(docScore.outputs["merge-risk-tier"], "low");
    assert.equal(docScore.outputs["security-review-skip"], "true");
    assert.equal(
      docScore.outputs["security-review-skip-reason"],
      "docs-only-low-risk",
    );

    const rawExec = path.join(dir, "raw-exec.bin");
    const riskExec = path.join(dir, "risk-exec.json");
    writeFileSync(rawExec, ":100644 100755 1111 2222 M\0docs/guide.md\0");
    const partExecPayload = path.join(dir, "part-exec.json");
    writeFileSync(
      partExecPayload,
      JSON.stringify({
        rawFile: rawExec,
        numstatFile: numstatDoc,
        patchFile: patchDoc,
        prNumber: 202,
        headSha: SHA_A,
        riskInputOutFile: riskExec,
      }),
    );
    executeCommand({
      command: "partition-pr-diff",
      workspaceDir: dir,
      payloadFile: partExecPayload,
    });
    const execScore = executeCommand({
      command: "score-merge-risk",
      workspaceDir: dir,
      payloadFile: riskExec,
    });
    assert.equal(execScore.outputs["security-review-skip"], "false");
    assert.equal(execScore.outputs["security-review-skip-reason"], "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reduce-pr-verdicts reads commentsFile and otelOutputsDir to apply fail-closed Codex fallback", () => {
  const dir = makeTempDir();
  try {
    const summaryFile = path.join(dir, "partition-summary.json");
    const outputsDir = path.join(dir, "structured");
    const otelDir = path.join(dir, "otel");
    const commentsFile = path.join(dir, "comments.json");
    mkdirSync(outputsDir, { recursive: true });
    mkdirSync(path.join(otelDir, "factory-otel-code-review-s01-fallback-1"), {
      recursive: true,
    });
    mkdirSync(path.join(otelDir, "factory-otel-code-review-s02-fallback-1"), {
      recursive: true,
    });
    writeFileSync(
      summaryFile,
      JSON.stringify({
        coverage_mode: "sharded",
        shards: [
          {
            id: "01",
            shardId: "shard-01",
            requiredFilesReviewed: ["src/a.mjs"],
          },
          {
            id: "02",
            shardId: "shard-02",
            requiredFilesReviewed: ["src/b.mjs"],
          },
        ],
      }),
    );
    writeFileSync(
      path.join(
        otelDir,
        "factory-otel-code-review-s01-fallback-1",
        "telemetry.jsonl",
      ),
      `${JSON.stringify({ outcome: "failure", failureClass: "rate-limit" })}\n`,
    );
    writeFileSync(
      path.join(
        otelDir,
        "factory-otel-code-review-s02-fallback-1",
        "telemetry.jsonl",
      ),
      `${JSON.stringify({ outcome: "failure", failureClass: "credit-stop" })}\n`,
    );
    writeFileSync(
      commentsFile,
      JSON.stringify([
        {
          id: 501,
          user: {
            id: CODEX_BOT_ID,
            login: "chatgpt-codex-connector[bot]",
            type: "Bot",
          },
          body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${SHA_A}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"commit_sha":null,"has_any_findings":null,"has_unresolved_findings":null,"status":null}} -->`,
        },
      ]),
    );

    const payloadFile = path.join(dir, "reduce.json");
    writeFileSync(
      payloadFile,
      JSON.stringify({
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: false,
        runSpecVerify: false,
        specEnabled: false,
        specSkip: true,
        securitySkipReason: "docs-only-low-risk",
        runAttempt: "1",
        partitionSummaryFile: summaryFile,
        structuredOutputsDir: outputsDir,
        otelOutputsDir: otelDir,
        commentsFile,
        expectedCodexBotId: CODEX_BOT_ID,
        expectedCodexBotLogin: "chatgpt-codex-connector[bot]",
      }),
    );

    const passed = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payloadFile,
    });
    const parsedPass = JSON.parse(passed.outputs["result-json"]);
    assert.equal(parsedPass.pipelineOutcome, "pass");
    assert.equal(parsedPass.codeVerdict, "pass");
    assert.equal(parsedPass.codeProvenance, "codex-fallback");
    assert.equal(parsedPass.securityVerdict, "skip");
    assert.equal(parsedPass.securitySkipReason, "docs-only-low-risk");

    writeFileSync(
      path.join(
        otelDir,
        "factory-otel-code-review-s02-fallback-1",
        "telemetry.jsonl",
      ),
      `${JSON.stringify({ outcome: "failure", failureClass: "timeout" })}\n`,
    );
    const failed = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payloadFile,
    });
    const parsedFail = JSON.parse(failed.outputs["result-json"]);
    assert.equal(parsedFail.pipelineOutcome, "fail");
    assert.equal(parsedFail.codeVerdict, "fail");
    assert.equal(parsedFail.codeProvenance, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("factory-pr-pipeline.yml and pr-require-checks.yml wire docs-only security skip, CLAUDE_LANES_DISABLED, and Codex fallback provenance", () => {
  const wf = readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "factory-pr-pipeline.yml"),
    "utf8",
  );
  const prRequireChecks = readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "pr-require-checks.yml"),
    "utf8",
  );
  assert.match(wf, /security-review-skip:/u);
  assert.match(wf, /security-review-skip-reason:/u);
  assert.match(wf, /CLAUDE_LANES_DISABLED/u);
  assert.match(wf, /code-claude-disabled != 'true'/u);
  assert.match(wf, /sec-claude-disabled != 'true'/u);
  assert.match(wf, /spec-claude-disabled != 'true'/u);
  const prVerdictsCmd = readFileSync(
    path.join(
      REPO_ROOT,
      ".github",
      "actions",
      "run-factory-core",
      "commands",
      "pr-verdicts.mjs",
    ),
    "utf8",
  );
  assert.doesNotMatch(wf, /199175422|49699333|19864447/u);
  assert.match(prVerdictsCmd, /CODEX_BOT_USER_ID/u);
  assert.match(prVerdictsCmd, /CODEX_BOT_USER_LOGIN/u);
  assert.match(wf, /factory-otel-\*-review-\*/u);
  assert.match(wf, /command:\s*await-codex-fallback/u);
  assert.match(wf, /needCodeReview:/u);
  assert.match(wf, /needSecurityReview:/u);
  assert.match(wf, /codeProvenance/u);
  assert.match(wf, /securitySkipReason/u);
  assert.doesNotMatch(
    prRequireChecks,
    /CLAUDE_LANES_DISABLED|CLAUDE_LANES_REPO_DISABLED/u,
  );
});

test("await-codex-fallback fetches paginated comments once without posting when no fallback is needed", async () => {
  const dir = makeTempDir();
  try {
    const commentsFile = path.join(dir, "pr-comments.json");
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.includes("page=2")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => [
            {
              id: 2,
              body: "<!-- factory-pr-pipeline-verdict -->",
              created_at: "2026-12-06T00:01:00Z",
              updated_at: "2026-12-06T00:01:00Z",
              user: { id: 10, login: "github-actions[bot]", type: "Bot" },
            },
          ],
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          link: '<https://api.github.com/repos/org/repo/issues/42/comments?per_page=100&page=2>; rel="next"',
        }),
        json: async () => [
          {
            id: 1,
            body: "first comment",
            created_at: "2026-12-06T00:00:00Z",
            updated_at: "2026-12-06T00:00:00Z",
            user: { id: 11, login: "octocat", type: "User" },
          },
        ],
      };
    };

    const res = await executeCommandAsync({
      command: "await-codex-fallback",
      workspaceDir: dir,
      token: "ghs_test",
      fetchImpl: /** @type {any} */ (fetchImpl),
      sleep: async () => {
        throw new Error("should not sleep when fallback is not needed");
      },
      payload: {
        repository: "org/repo",
        prNumber: 42,
        headSha: SHA_A,
        needCodeReview: false,
        needSecurityReview: false,
        commentsFile,
      },
    });
    assert.equal(res.outputs["wait-reason"], "no-codex-fallback-needed");
    assert.equal(res.outputs.polls, "1");
    assert.equal(res.outputs["requests-posted"], "0");
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.method === "GET"));
    const written = JSON.parse(readFileSync(commentsFile, "utf8"));
    assert.equal(written.length, 2);
    assert.equal(written[1].body, "<!-- factory-pr-pipeline-verdict -->");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("await-codex-fallback requests security review in parallel while code runs and passes live receipt into reduce-pr-verdicts", async () => {
  const dir = makeTempDir();
  try {
    const commentsFile = path.join(dir, "pr-comments.json");
    const summaryFile = path.join(dir, "partition-summary.json");
    const outputsDir = path.join(dir, "structured");
    mkdirSync(outputsDir, { recursive: true });
    writeFileSync(
      summaryFile,
      JSON.stringify({
        coverage_mode: "full",
        shards: [
          {
            id: "01",
            shardId: "shard-01",
            requiredFilesReviewed: ["src/a.ts"],
          },
        ],
      }),
    );

    let clockMs = 0;
    const sleeps = [];
    const postedBodies = [];
    let getCount = 0;

    const fetchImpl = async (_url, init) => {
      if (init?.method === "POST") {
        postedBodies.push(JSON.parse(String(init.body)).body);
        return {
          ok: true,
          status: 201,
          headers: new Headers(),
          json: async () => ({ id: 901 }),
        };
      }
      getCount += 1;
      if (getCount === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => [
            {
              id: 500,
              body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${SHA_A}","has_any_findings":null,"has_unresolved_findings":null,"status":"running"},"security_review":null} -->`,
              created_at: "2026-12-06T00:00:00Z",
              updated_at: "2026-12-06T00:00:00Z",
              user: {
                id: CODEX_BOT_ID,
                login: CODEX_BOT_USER_LOGIN,
                type: "Bot",
              },
            },
          ],
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => [
          {
            id: 500,
            body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${SHA_A}","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"},"security_review":{"commit_sha":"${SHA_A}","has_any_findings":null,"has_unresolved_findings":null,"status":"completed"}} -->`,
            created_at: "2026-12-06T00:00:00Z",
            updated_at: "2026-12-06T00:01:00Z",
            user: {
              id: CODEX_BOT_ID,
              login: CODEX_BOT_USER_LOGIN,
              type: "Bot",
            },
          },
          {
            id: 501,
            body: `<!-- codex-review-receipt:v1 -->\n\n### 🛡️ Codex Security Review\n\nSecurity review completed. No security issues were found in this pull request.\n\n**Reviewed commit:** \`${SHA_A.slice(0, 10)}\``,
            created_at: "2026-12-06T00:01:00Z",
            updated_at: "2026-12-06T00:01:00Z",
            user: {
              id: CODEX_BOT_ID,
              login: CODEX_BOT_USER_LOGIN,
              type: "Bot",
            },
          },
        ],
      };
    };

    const waitRes = await executeCommandAsync({
      command: "await-codex-fallback",
      workspaceDir: dir,
      token: "ghs_test",
      fetchImpl: /** @type {any} */ (fetchImpl),
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
      payload: {
        repository: "org/repo",
        prNumber: 77,
        headSha: SHA_A,
        needCodeReview: true,
        needSecurityReview: true,
        commentsFile,
      },
    });
    assert.equal(waitRes.outputs["wait-reason"], "codex-stages-completed");
    assert.equal(waitRes.outputs.polls, "2");
    assert.equal(waitRes.outputs["requests-posted"], "1");
    assert.deepEqual(postedBodies, [
      `@codex security review\n${CODEX_SECURITY_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
    ]);
    assert.deepEqual(sleeps, [15_000]);

    const reducedRes = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payload: {
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: true,
        runSpecVerify: false,
        specEnabled: false,
        specSkip: true,
        runAttempt: "1",
        partitionSummaryFile: summaryFile,
        structuredOutputsDir: outputsDir,
        commentsFile,
        codeClaudeDisabled: true,
        securityClaudeDisabled: true,
      },
    });
    const reduced = JSON.parse(reducedRes.outputs["result-json"]);
    assert.equal(reduced.pipelineOutcome, "pass");
    assert.equal(reduced.codeVerdict, "pass");
    assert.equal(reduced.codeProvenance, "codex-fallback");
    assert.equal(reduced.securityVerdict, "pass");
    assert.equal(reduced.securityProvenance, "codex-fallback");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("await-codex-fallback warns fail-open on POST HTTP error, avoids duplicate posts, and exits early after ack grace", async () => {
  const dir = makeTempDir();
  try {
    const commentsFile = path.join(dir, "pr-comments.json");
    let clockMs = 0;
    const warnings = [];
    const postBodies = [];
    const fetchImpl = async (_url, init) => {
      if (init?.method === "POST") {
        postBodies.push(JSON.parse(String(init.body)).body);
        return {
          ok: false,
          status: 403,
          headers: new Headers(),
          json: async () => ({}),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => [],
      };
    };

    const res = await executeCommandAsync({
      command: "await-codex-fallback",
      workspaceDir: dir,
      token: "ghs_test",
      fetchImpl: /** @type {any} */ (fetchImpl),
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
      warn: (msg) => {
        warnings.push(msg);
      },
      payload: {
        repository: "org/repo",
        prNumber: 88,
        headSha: SHA_A,
        needCodeReview: true,
        needSecurityReview: false,
        commentsFile,
        initialOpenGraceMs: 20_000,
        pollIntervalMs: 15_000,
        requestAckGraceMs: 45_000,
        maxWaitMs: 240_000,
      },
    });
    assert.equal(res.outputs["wait-reason"], "codex-request-unacknowledged");
    assert.equal(res.outputs["requests-posted"], "0");
    assert.deepEqual(postBodies, [
      `@codex review\n${CODEX_CODE_REQUEST_MARKER_PREFIX}${SHA_A} -->`,
    ]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /HTTP 403/u);
    assert.ok(clockMs < 240_000, "must exit early well before 240s maxWaitMs");
    assert.deepEqual(JSON.parse(readFileSync(commentsFile, "utf8")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("await-codex-fallback skips waiting when codexProviderDisabled is true while still writing PR comments", async () => {
  const dir = makeTempDir();
  try {
    const commentsFile = path.join(dir, "pr-comments.json");
    const calls = [];
    const fetchImpl = async (_url, init) => {
      calls.push(init?.method ?? "GET");
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => [
          {
            id: 700,
            body: "existing comment",
            created_at: "2026-12-06T00:00:00Z",
            updated_at: "2026-12-06T00:00:00Z",
            user: { id: 1, login: "octocat", type: "User" },
          },
        ],
      };
    };

    const res = await executeCommandAsync({
      command: "await-codex-fallback",
      workspaceDir: dir,
      token: "ghs_test",
      fetchImpl: /** @type {any} */ (fetchImpl),
      sleep: async () => {
        throw new Error("must not sleep when codexProviderDisabled is true");
      },
      payload: {
        repository: "org/repo",
        prNumber: 91,
        headSha: SHA_A,
        needCodeReview: true,
        needSecurityReview: true,
        codexProviderDisabled: true,
        commentsFile,
      },
    });
    assert.equal(res.outputs["wait-reason"], "codex-provider-disabled");
    assert.equal(res.outputs.polls, "1");
    assert.equal(res.outputs["requests-posted"], "0");
    assert.deepEqual(calls, ["GET"]);
    assert.equal(JSON.parse(readFileSync(commentsFile, "utf8")).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("score-merge-risk emits high-risk-files and reduce-pr-verdicts enforces same-repo Tier-3 vs fork fail-closed", () => {
  const dir = makeTempDir();
  try {
    const risk = executeCommand({
      command: "score-merge-risk",
      workspaceDir: dir,
      payload: {
        files: [
          {
            filename: ".github/workflows/deploy.yml",
            additions: 10,
            deletions: 2,
            changes: 12,
          },
          {
            filename: "src/auth/token-broker.ts",
            additions: 20,
            deletions: 5,
            changes: 25,
          },
        ],
      },
    });
    const highRiskFiles = JSON.parse(risk.outputs["high-risk-files"]);
    assert.ok(highRiskFiles.includes(".github/workflows/deploy.yml"));
    assert.ok(highRiskFiles.includes("src/auth/token-broker.ts"));

    const summaryFile = path.join(dir, "partition-summary.json");
    const outputsDir = path.join(dir, "structured");
    mkdirSync(outputsDir, { recursive: true });
    writeFileSync(
      summaryFile,
      JSON.stringify({
        coverage_mode: "full",
        shards: [
          {
            id: "01",
            shardId: "shard-01",
            requiredFilesReviewed: ["src/auth/token-broker.ts"],
          },
        ],
      }),
    );

    const sameRepoOff = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payload: {
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: true,
        runSpecVerify: true,
        specEnabled: true,
        specSkip: false,
        partitionSummaryFile: summaryFile,
        structuredOutputsDir: outputsDir,
        isSameRepo: true,
        degradation: { isSameRepo: true, factoryLanesOff: true },
        codeClaudeDisabled: true,
        securityClaudeDisabled: true,
      },
    });
    const parsedSameRepo = JSON.parse(sameRepoOff.outputs["result-json"]);
    assert.equal(parsedSameRepo.pipelineOutcome, "pass");
    assert.equal(parsedSameRepo.codeProvenance, "factory-off-deterministic");
    assert.equal(
      parsedSameRepo.securityProvenance,
      "factory-off-deterministic",
    );
    assert.equal(parsedSameRepo.specProvenance, "factory-off-deterministic");

    const forkOff = executeCommand({
      command: "reduce-pr-verdicts",
      workspaceDir: dir,
      payload: {
        headSha: SHA_A,
        ctxResult: "success",
        stage: "all",
        runCodeReview: true,
        runSecurityReview: true,
        runSpecVerify: true,
        specEnabled: true,
        specSkip: false,
        partitionSummaryFile: summaryFile,
        structuredOutputsDir: outputsDir,
        isSameRepo: false,
        degradation: { isSameRepo: false, factoryLanesOff: true },
        codeClaudeDisabled: true,
        securityClaudeDisabled: true,
      },
    });
    const parsedFork = JSON.parse(forkOff.outputs["result-json"]);
    assert.equal(parsedFork.pipelineOutcome, "fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
