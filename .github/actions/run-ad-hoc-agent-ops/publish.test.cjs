"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { makeTemporaryDirectory } = require("../../scripts/temporary-directories.cjs");

require("../../scripts/use-text-rules-fixture.cjs");

test("publish.mjs blocks excluded patches, persists report-dir before PR open failure, and reuses existing open PR", async () => {
  const { ensureDraftPullRequest, runPublish } = await import("./publish.mjs");
  const root = makeTemporaryDirectory("ad-hoc-publish-");
  const structuredFile = path.join(root, "structured.json");
  const patchFile = path.join(root, "changes.patch");
  const reportDir = path.join(root, "report");
  const outputFile = path.join(root, "github-output");
  fs.writeFileSync(outputFile, "");
  fs.writeFileSync(patchFile, "diff --git a/hosts/desk/wslconfig b/hosts/desk/wslconfig\n");

  const perfPayload = {
    status: "changes-proposed",
    capability: "perf-hill-climb",
    mode: "draft-pr",
    summary: "Optimized parser inner loop.",
    changes: [],
    findings: [],
    files_changed: ["src/parser.ts"],
    checks: [{ command: "npm test", result: "passed", detail: "" }],
    remaining_work: [],
    benchmark: {
      command: "node bench/parser.mjs",
      samples: 9,
      baseline_median_ms: 50,
      candidate_median_ms: 42,
      improvement_pct: 16,
      sigma_separation: 3.8,
    },
    harness_problems: Array.from({ length: 8 }, (_, i) => `cache miss ${i}`),
  };
  fs.writeFileSync(structuredFile, JSON.stringify(perfPayload));

  const blocked = await runPublish({
    env: {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      AD_HOC_OPERATION: "evaluate",
      CAPABILITY: "perf-hill-climb",
      MODE: "draft-pr",
      AGENT_OUTCOME: "success",
      EXCLUDE_PATHS_JSON: '["hosts/**"]',
      STRUCTURED_OUTPUT_PATH: structuredFile,
      PATCH_PATH: patchFile,
      REPORT_DIR: reportDir,
      GITHUB_OUTPUT: outputFile,
    },
  });
  assert.equal(blocked.outputs["harness-problems-count"], "8");
  assert.equal(JSON.parse(blocked.outputs["harness-problems-json"]).length, 5);
  assert.equal(blocked.outputs["should-publish"], "false");
  assert.match(blocked.outputs["publish-blocked-reason"], /hosts\/desk\/wslconfig/u);
  assert.equal(
    fs.existsSync(path.join(reportDir, "changes.patch")),
    false,
    "unpushed or rejected patches must never be copied into the 14-day report artifact",
  );

  fs.writeFileSync(patchFile, "diff --git a/src/parser.ts b/src/parser.ts\n");
  fs.writeFileSync(outputFile, "");
  await assert.rejects(
    runPublish({
      env: {
        STANDARDS_DIR: process.env.STANDARDS_DIR,
        AD_HOC_OPERATION: "publish",
        CAPABILITY: "perf-hill-climb",
        MODE: "draft-pr",
        AGENT_OUTCOME: "success",
        PUSHED: "true",
        TARGET_BRANCH: "automation/ad-hoc-perf-hill-climb-55",
        BASE_BRANCH: "main",
        STRUCTURED_OUTPUT_PATH: structuredFile,
        PATCH_PATH: patchFile,
        REPORT_DIR: reportDir,
        GITHUB_OUTPUT: outputFile,
      },
      openDraftPr: async () => {
        throw new Error("HTTP 422");
      },
    }),
    /HTTP 422/u,
  );
  const failOut = fs.readFileSync(outputFile, "utf8");
  assert.match(failOut, /report-dir=/u);
  assert.match(failOut, /outcome=failed/u);
  assert.match(failOut, /task-result=failure/u);
  const failedJson = JSON.parse(fs.readFileSync(path.join(reportDir, "result.json"), "utf8"));
  assert.equal(failedJson.outcome, "failed");
  assert.equal(failedJson.shouldPublishPr, false);
  assert.equal(
    fs.existsSync(path.join(reportDir, "changes.patch")),
    true,
    "verified pushed patches should be archived in the report artifact",
  );

  const mintSkipped = await runPublish({
    env: {
      STANDARDS_DIR: process.env.STANDARDS_DIR,
      AD_HOC_OPERATION: "evaluate",
      CAPABILITY: "perf-hill-climb",
      MODE: "draft-pr",
      AGENT_OUTCOME: "success",
      PUSHED: "true",
      MINT_SKIP_STATUS: "skipped-kill-switch",
      STRUCTURED_OUTPUT_PATH: structuredFile,
      PATCH_PATH: patchFile,
      REPORT_DIR: reportDir,
      GITHUB_OUTPUT: outputFile,
    },
  });
  assert.equal(mintSkipped.outputs.outcome, "skipped");
  assert.equal(mintSkipped.outputs["should-publish"], "false");

  const rerun = (patchResponse) => {
    const patches = [];
    const publication = ensureDraftPullRequest({
      apiUrl: "https://api.github.com",
      token: "tok",
      repository: "melodic-software/ci-workflows",
      title: "fix: the proven change",
      body: "Checks: passed",
      headBranch: "automation/ad-hoc-perf-hill-climb-55",
      baseBranch: "main",
      fetchImpl: async (url, init) => {
        if (init?.method === "PATCH") {
          patches.push({ url, body: JSON.parse(init.body) });
          return patchResponse;
        }
        assert.match(url, /head=melodic-software%3Aautomation/u);
        return {
          ok: true,
          json: async () => [{ number: 123, html_url: "https://github.com/org/repo/pull/123" }],
        };
      },
    });
    return { patches, publication };
  };

  const updated = rerun({ ok: true });
  assert.equal((await updated.publication).number, "123");
  assert.deepEqual(updated.patches, [
    {
      url: "https://api.github.com/repos/melodic-software/ci-workflows/pulls/123",
      body: { title: "fix: the proven change", body: "Checks: passed" },
    },
  ]);

  const refused = rerun({ ok: false, status: 422, text: async () => "refused" });
  await assert.rejects(refused.publication, (error) => {
    assert.match(error.message, /Failed to update the text of PR #123 \(HTTP 422\): refused/u);
    assert.equal(error.pr.number, "123");
    return true;
  });
});

const OPEN = { number: 9, html_url: "https://github.com/org/repo/pull/9", draft: true };
const refusal = (status) => ({ ok: false, status, text: async () => "GitHub is not well" });
const answer = (data) => ({ ok: true, status: 200, json: async () => data });

async function openWithAnswers(answers, options = {}) {
  const { ensureDraftPullRequest } = await import("./publish.mjs");
  const requests = [];
  const publication = ensureDraftPullRequest({
    apiUrl: "https://api.github.com",
    token: "tok",
    repository: "melodic-software/ci-workflows",
    title: "fix: sort the list",
    body: "Checks: passed",
    headBranch: "automation/ad-hoc-custom-9",
    baseBranch: "main",
    fetchImpl: async (url, { method = "GET" } = {}) => {
      requests.push(`${method} ${new URL(url).pathname.split("/").slice(4).join("/")}`);
      return answers.shift();
    },
    retryOptions: { sleep: async () => {} },
    ...options,
  });
  return { publication, requests };
}

test("a pull request that GitHub fails to open is tried again after a new look for it", async () => {
  const { publication, requests } = await openWithAnswers([
    refusal(502),
    answer([]),
    refusal(500),
    answer([]),
    answer(OPEN),
  ]);
  assert.equal((await publication).number, "9");
  assert.deepEqual(requests, ["GET pulls", "GET pulls", "POST pulls", "GET pulls", "POST pulls"]);
});

test("a pull request that GitHub opened in spite of its error is used", async () => {
  const used = await openWithAnswers([answer([]), refusal(500), answer([OPEN])]);
  assert.equal((await used.publication).number, "9");
  assert.deepEqual(used.requests, ["GET pulls", "POST pulls", "GET pulls"]);
});

test("a pull request that GitHub refuses is not tried again", async () => {
  const { publication, requests } = await openWithAnswers([answer([]), refusal(422)]);
  await assert.rejects(publication, /Failed to open PR \(HTTP 422\): GitHub is not well/u);
  assert.deepEqual(requests, ["GET pulls", "POST pulls"]);
});

test("a repeated run never reports a hold on a pull request that is ready for review", async () => {
  const ready = { ...OPEN, draft: false };
  const held = await openWithAnswers([answer([ready])], { isHeld: true });
  await assert.rejects(held.publication, (error) => {
    assert.match(error.message, /^PR #9 is ready for review, so nothing holds the new commit/u);
    assert.equal(error.pr.number, "9");
    return true;
  });
  assert.deepEqual(held.requests, ["GET pulls"]);

  for (const [found, isHeld] of [
    [OPEN, true],
    [ready, false],
  ]) {
    const reused = await openWithAnswers([answer([found]), answer({})], { isHeld });
    assert.equal((await reused.publication).number, "9");
    assert.deepEqual(reused.requests, ["GET pulls", "PATCH pulls/9"]);
  }
});

test("publish.mjs opens a held mode=pr pull request as a draft without a label, and marks only an unheld one ready", async () => {
  const { ensureDraftPullRequest, runPublish } = await import("./publish.mjs");
  const root = makeTemporaryDirectory("ad-hoc-pr-hold-");
  const structuredFile = path.join(root, "structured.json");
  const patchFile = path.join(root, "changes.patch");
  const reportDir = path.join(root, "report");
  const outputFile = path.join(root, "github-output");
  fs.writeFileSync(outputFile, "");
  fs.writeFileSync(patchFile, "diff --git a/src/a.ts b/src/a.ts\n");
  fs.writeFileSync(
    structuredFile,
    JSON.stringify({
      status: "changes-proposed",
      capability: "simplify-code",
      mode: "pr",
      summary: "Simplified parser helper.",
      changes: [],
      findings: [],
      files_changed: ["src/a.ts"],
      checks: [{ command: "npm test", result: "passed", detail: "" }],
      remaining_work: [],
      harness_problems: [],
    }),
  );

  const requests = [];
  const fakeFetch = async (url, init = {}) => {
    requests.push({
      method: init.method ?? "GET",
      url,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if ((init.method ?? "GET") === "GET") {
      return { ok: true, json: async () => [] };
    }
    if (url.endsWith("/pulls")) {
      return {
        ok: true,
        json: async () => ({
          number: 321,
          html_url: "https://github.com/org/repo/pull/321",
          node_id: "PR_node_321",
        }),
      };
    }
    if (url.endsWith("/graphql")) {
      return {
        ok: true,
        json: async () => ({
          data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
        }),
      };
    }
    return { ok: true, json: async () => [] };
  };

  const baseEnv = {
    STANDARDS_DIR: process.env.STANDARDS_DIR,
    AD_HOC_OPERATION: "publish",
    CAPABILITY: "simplify-code",
    MODE: "pr",
    HOLD_INPUT: "",
    HOLD: "true",
    ISSUE_ARTIFACT_REF: "#42:RESEARCH.md",
    AGENT_OUTCOME: "success",
    PUSHED: "true",
    GITHUB_REPOSITORY: "melodic-software/ci-workflows",
    GITHUB_RUN_ID: "900",
    GH_TOKEN: "tok",
    TARGET_BRANCH: "automation/ad-hoc-simplify-code-900",
    BASE_BRANCH: "main",
    STRUCTURED_OUTPUT_PATH: structuredFile,
    PATCH_PATH: patchFile,
    REPORT_DIR: reportDir,
    GITHUB_OUTPUT: outputFile,
  };

  const published = await runPublish({
    env: baseEnv,
    openDraftPr: (opts) => {
      assert.equal(opts.isHeld, true);
      return ensureDraftPullRequest({ ...opts, fetchImpl: fakeFetch });
    },
  });

  assert.equal(published.outputs["pr-number"], "321");
  const postOrder = requests.filter((r) => r.method === "POST").map((r) => r.url);
  assert.equal(postOrder.length, 1, "a held pull request gets no label and is not marked ready");
  assert.match(postOrder[0], /\/pulls$/u);

  const prReq = requests.find((r) => r.method === "POST" && r.url.endsWith("/pulls"));
  assert.equal(prReq.body.draft, true);
  assert.deepEqual(prReq.body.body.match(/^## .+$/gmu), [
    "## Summary",
    "## Verification",
    "## Risk",
  ]);
  assert.match(prReq.body.body, /comes from #42, which stays open/u);

  const resumedRequests = [];
  const resumedDraftFetch = async (url, init = {}) => {
    resumedRequests.push({
      method: init.method ?? "GET",
      url,
      body: init.body ? JSON.parse(init.body) : null,
    });
    if ((init.method ?? "GET") === "GET") {
      return {
        ok: true,
        json: async () => [
          {
            number: 323,
            html_url: "https://github.com/org/repo/pull/323",
            node_id: "PR_node_323",
            draft: true,
          },
        ],
      };
    }
    if (init.method === "PATCH" && url.endsWith("/pulls/323")) {
      return { ok: true };
    }
    if (url.endsWith("/graphql")) {
      return {
        ok: true,
        json: async () => ({
          data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
        }),
      };
    }
    throw new Error(`unexpected resumed draft request: ${init.method} ${url}`);
  };
  const resume = (env) =>
    runPublish({
      env: { ...baseEnv, ...env },
      openDraftPr: (opts) => ensureDraftPullRequest({ ...opts, fetchImpl: resumedDraftFetch }),
    });
  const postsOfResumed = () => resumedRequests.filter((r) => r.method === "POST");
  assert.equal((await resume({})).outputs["pr-number"], "323");
  assert.deepEqual(postsOfResumed(), []);

  assert.equal((await resume({ HOLD: "false" })).outputs["pr-number"], "323");
  assert.equal(postsOfResumed().length, 1);
  const resumedGql = resumedRequests.find((r) => r.url.endsWith("/graphql"));
  assert.match(resumedGql.body.query, /markPullRequestReadyForReview/u);
  assert.deepEqual(resumedGql.body.variables, { pullRequestId: "PR_node_323" });
});

test("publish.mjs renders bare #N for same-repo ISSUE_ARTIFACT_REF and qualified owner/repo#N for cross-repo ref", async () => {
  const { runPublish } = await import("./publish.mjs");
  const root = makeTemporaryDirectory("adhoc-ref-scope-");
  const structuredDir = path.join(root, "structured");
  const patchDir = path.join(root, "patch");
  fs.mkdirSync(structuredDir, { recursive: true });
  fs.mkdirSync(patchDir, { recursive: true });
  fs.writeFileSync(
    path.join(structuredDir, "output.json"),
    JSON.stringify({
      status: "changes-proposed",
      capability: "simplify-code",
      mode: "draft-pr",
      summary: "Simplified helper.",
      changes: [],
      findings: [],
      files_changed: ["src/a.ts"],
      checks: [{ command: "npm test", result: "passed", detail: "" }],
      remaining_work: [],
      harness_problems: [],
    }),
  );
  fs.writeFileSync(
    path.join(patchDir, "patch.diff"),
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
  );
  const bodies = [];
  for (const [ref, repo] of [
    ["Melodic-Software/CI-Workflows#42:RESEARCH.md", "melodic-software/ci-workflows"],
    ["other-org/other-repo#42:RESEARCH.md", "melodic-software/ci-workflows"],
  ]) {
    await runPublish({
      env: {
        STANDARDS_DIR: process.env.STANDARDS_DIR,
        AD_HOC_OPERATION: "publish",
        CAPABILITY: "simplify-code",
        MODE: "draft-pr",
        AGENT_OUTCOME: "success",
        PUSHED: "true",
        TARGET_BRANCH: "automation/ad-hoc-simplify-code-1",
        BASE_BRANCH: "main",
        GITHUB_REPOSITORY: repo,
        ISSUE_ARTIFACT_REF: ref,
        STRUCTURED_OUTPUT_PATH: structuredDir,
        PATCH_PATH: patchDir,
        REPORT_DIR: path.join(root, `report-${bodies.length}`),
      },
      openDraftPr: async ({ body }) => {
        bodies.push(body);
        return { number: "10", url: "https://github.com/org/repo/pull/10" };
      },
    });
  }
  assert.match(bodies[0], / #42, which stays open/u);
  assert.match(bodies[1], / other-org\/other-repo#42, which stays open/u);
});

test("publish.mjs closes only the issue named by CLOSES_ISSUE", async () => {
  const { runPublish } = await import("./publish.mjs");
  const root = makeTemporaryDirectory("adhoc-closes-");
  const structuredDir = path.join(root, "structured");
  const patchDir = path.join(root, "patch");
  fs.mkdirSync(structuredDir, { recursive: true });
  fs.mkdirSync(patchDir, { recursive: true });
  fs.writeFileSync(
    path.join(structuredDir, "output.json"),
    JSON.stringify({
      status: "changes-proposed",
      capability: "simplify-code",
      mode: "draft-pr",
      summary: "Closes #999.",
      changes: [],
      findings: [],
      files_changed: ["src/a.ts"],
      checks: [{ command: "npm test", result: "passed", detail: "" }],
      remaining_work: [],
      harness_problems: [],
    }),
  );
  fs.writeFileSync(
    path.join(patchDir, "patch.diff"),
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
  );
  const bodies = [];
  for (const issueEnv of [{ CLOSES_ISSUE: "#7" }, { ISSUE_ARTIFACT_REF: "#42:RESEARCH.md" }, {}]) {
    await runPublish({
      env: {
        STANDARDS_DIR: process.env.STANDARDS_DIR,
        AD_HOC_OPERATION: "publish",
        CAPABILITY: "simplify-code",
        MODE: "draft-pr",
        AGENT_OUTCOME: "success",
        PUSHED: "true",
        TARGET_BRANCH: "automation/ad-hoc-simplify-code-1",
        BASE_BRANCH: "main",
        GITHUB_REPOSITORY: "melodic-software/ci-workflows",
        STRUCTURED_OUTPUT_PATH: structuredDir,
        PATCH_PATH: patchDir,
        REPORT_DIR: path.join(root, `report-${bodies.length}`),
        ...issueEnv,
      },
      openDraftPr: async ({ body }) => {
        bodies.push(body);
        return { number: "10", url: "https://github.com/org/repo/pull/10" };
      },
    });
  }
  const { extractClosingIssueNumbers } = await import("#automation-core/presentation");
  assert.deepEqual(bodies.map(extractClosingIssueNumbers), [["#7"], [], []]);
});
