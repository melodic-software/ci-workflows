import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildMatrix,
  extractAnalysisLanguage,
  main,
  parseLanguages,
  resolveCodeqlScan,
} from "./resolve.mjs";

const HEAD_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OLD_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const NOW_MS = Date.parse("2026-12-20T12:00:00Z");

function mockResponse({
  status = 200,
  body = [],
  remaining = "4500",
  limit = "5000",
  used = "500",
  reset = "1797800000",
  resource = "core",
} = {}) {
  const headers = new Headers();
  if (limit !== null) headers.set("x-ratelimit-limit", String(limit));
  if (remaining !== null)
    headers.set("x-ratelimit-remaining", String(remaining));
  if (used !== null) headers.set("x-ratelimit-used", String(used));
  if (reset !== null) headers.set("x-ratelimit-reset", String(reset));
  if (resource !== null) headers.set("x-ratelimit-resource", String(resource));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    async json() {
      return body;
    },
  };
}

test("buildMatrix assigns autobuild to go and none to all other allowed languages", () => {
  const matrix = buildMatrix([
    "actions",
    "csharp",
    "go",
    "javascript-typescript",
    "python",
  ]);
  assert.deepEqual(matrix, {
    include: [
      { language: "actions", build_mode: "none" },
      { language: "csharp", build_mode: "none" },
      { language: "go", build_mode: "autobuild" },
      { language: "javascript-typescript", build_mode: "none" },
      { language: "python", build_mode: "none" },
    ],
  });
});

test("parseLanguages rejects invalid JSON, empty arrays, and unsupported languages", () => {
  assert.throws(() => parseLanguages("not-json"), /valid JSON array/u);
  assert.throws(() => parseLanguages("[]"), /non-empty JSON array/u);
  assert.throws(
    () => parseLanguages('["ruby"]'),
    /unsupported CodeQL language/u,
  );
  assert.deepEqual(parseLanguages('["go","actions","go"]'), ["go", "actions"]);
});

test("extractAnalysisLanguage matches both leading-slash and bare language categories", () => {
  assert.equal(
    extractAnalysisLanguage({ category: "/language:javascript-typescript" }),
    "javascript-typescript",
  );
  assert.equal(
    extractAnalysisLanguage({ category: "language:python" }),
    "python",
  );
  assert.equal(extractAnalysisLanguage({ category: "other" }), null);
});

test("handles 404 gracefully as no-prior-analysis and records API budget", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolve-codeql-"));
  try {
    let seenUrl = "";
    let seenHeaders = null;
    const result = await resolveCodeqlScan({
      token: "test-token",
      repository: "melodic-software/ci-workflows",
      headSha: HEAD_SHA,
      languages: '["actions","go"]',
      budgetDir: tempDir,
      now: () => NOW_MS,
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenHeaders = init.headers;
        return mockResponse({ status: 404, remaining: "4200" });
      },
    });
    assert.equal(
      seenUrl,
      "https://api.github.com/repos/melodic-software/ci-workflows/code-scanning/analyses?ref=refs/heads/main&per_page=100",
    );
    assert.equal(seenHeaders.Accept, "application/vnd.github+json");
    assert.equal(seenHeaders["X-GitHub-Api-Version"], "2022-11-28");
    assert.equal(seenHeaders.Authorization, "Bearer test-token");
    assert.equal(result.shouldRun, true);
    assert.equal(result.skipReason, "no-prior-analysis");
    assert.deepEqual(result.matrix, {
      include: [
        { language: "actions", build_mode: "none" },
        { language: "go", build_mode: "autobuild" },
      ],
    });
    const budgetLog = readFileSync(
      path.join(tempDir, "api-budget", "github-token"),
      "utf8",
    );
    assert.match(
      budgetLog,
      /^404 5000 4200 500 1797800000 core repos\/\{repo\}\/\{x\}\/\{x\}\n$/u,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("force=true always runs with skip-reason forced without calling API", async () => {
  let fetchCalled = false;
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["python"]',
    force: "true",
    minRateLimitRemaining: "9999",
    now: () => NOW_MS,
    fetchImpl: async () => {
      fetchCalled = true;
      return mockResponse({ remaining: "10" });
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "forced");
  assert.deepEqual(result.matrix, {
    include: [{ language: "python", build_mode: "none" }],
  });
});

test("skips with rate-limit-budget when x-ratelimit-remaining is below threshold", async () => {
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions"]',
    minRateLimitRemaining: "2000",
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({ status: 200, remaining: "1999", body: [] }),
  });
  assert.equal(result.shouldRun, false);
  assert.equal(result.skipReason, "rate-limit-budget");
  assert.equal(result.rateLimitRemaining, 1999);
});

test("skips with unchanged-within-freshness-window when every language matches headSha and age < maxAgeDays", async () => {
  const twoDaysAgo = new Date(NOW_MS - 2 * 86_400_000).toISOString();
  const tenDaysAgo = new Date(NOW_MS - 10 * 86_400_000).toISOString();
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions","python"]',
    maxAgeDays: "7",
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({
        body: [
          {
            category: "/language:actions",
            commit_sha: OLD_SHA,
            created_at: tenDaysAgo,
          },
          {
            category: "/language:actions",
            commit_sha: HEAD_SHA,
            created_at: twoDaysAgo,
          },
          {
            category: "language:python",
            commit_sha: HEAD_SHA,
            created_at: twoDaysAgo,
          },
        ],
      }),
  });
  assert.equal(result.shouldRun, false);
  assert.equal(result.skipReason, "unchanged-within-freshness-window");
});

test("runs with stale-analysis when unchanged analysis is >= maxAgeDays old", async () => {
  const exactlySevenDaysAgo = new Date(NOW_MS - 7 * 86_400_000).toISOString();
  const fresh = new Date(NOW_MS - 86_400_000).toISOString();
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions","python"]',
    maxAgeDays: "7",
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({
        body: [
          {
            category: "/language:actions",
            commit_sha: HEAD_SHA,
            created_at: fresh,
          },
          {
            category: "/language:python",
            commit_sha: HEAD_SHA,
            created_at: exactlySevenDaysAgo,
          },
        ],
      }),
  });
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "stale-analysis");
});

test("runs with new-commits when latest analysis has a different commit_sha", async () => {
  const oneHourAgo = new Date(NOW_MS - 3_600_000).toISOString();
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["javascript-typescript"]',
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({
        body: [
          {
            category: "/language:javascript-typescript",
            commit_sha: OLD_SHA,
            created_at: oneHourAgo,
          },
        ],
      }),
  });
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "new-commits");
});

test("runs with missing-language when any requested language lacks a prior analysis", async () => {
  const oneHourAgo = new Date(NOW_MS - 3_600_000).toISOString();
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions","csharp"]',
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({
        body: [
          {
            category: "/language:actions",
            commit_sha: HEAD_SHA,
            created_at: oneHourAgo,
          },
        ],
      }),
  });
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "missing-language");
});

test("throws on unsupported language before calling fetch", async () => {
  let fetchCalled = false;
  await assert.rejects(
    () =>
      resolveCodeqlScan({
        token: "test-token",
        repository: "melodic-software/ci-workflows",
        headSha: HEAD_SHA,
        languages: '["rust"]',
        fetchImpl: async () => {
          fetchCalled = true;
          return mockResponse();
        },
      }),
    /unsupported CodeQL language/u,
  );
  assert.equal(fetchCalled, false);
});

test("throws on unexpected non-404 API error without leaking token", async () => {
  await assert.rejects(
    () =>
      resolveCodeqlScan({
        token: "super-secret-token-value",
        repository: "melodic-software/ci-workflows",
        headSha: HEAD_SHA,
        languages: '["actions"]',
        fetchImpl: async () => mockResponse({ status: 500, remaining: "4000" }),
      }),
    (error) => {
      assert.match(error.message, /HTTP 500/u);
      assert.doesNotMatch(error.message, /super-secret-token-value/u);
      return true;
    },
  );
});

test("rate-limit-budget takes precedence over 404 when quota is exhausted", async () => {
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions"]',
    minRateLimitRemaining: "2000",
    fetchImpl: async () => mockResponse({ status: 404, remaining: "50" }),
  });
  assert.equal(result.shouldRun, false);
  assert.equal(result.skipReason, "rate-limit-budget");
});

test("runs under default 400 floor when GITHUB_TOKEN has limit=1000 and remaining=900", async () => {
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions"]',
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({ status: 200, limit: "1000", remaining: "900", body: [] }),
  });
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "no-prior-analysis");
  assert.equal(result.rateLimitRemaining, 900);
});

test("skips under default 400 floor when limit=1000 and remaining=350", async () => {
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions"]',
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({ status: 200, limit: "1000", remaining: "350", body: [] }),
  });
  assert.equal(result.shouldRun, false);
  assert.equal(result.skipReason, "rate-limit-budget");
  assert.equal(result.rateLimitRemaining, 350);
});

test("clamps unreachable requested floor to half of x-ratelimit-limit (2000 clamped to 500 for limit=1000)", async () => {
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions"]',
    minRateLimitRemaining: "2000",
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({ status: 200, limit: "1000", remaining: "600", body: [] }),
  });
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "no-prior-analysis");
  assert.equal(result.rateLimitRemaining, 600);
});

test("sanitizes unknown x-ratelimit-resource values to na in API budget log", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolve-codeql-res-"));
  try {
    await resolveCodeqlScan({
      token: "test-token",
      repository: "melodic-software/ci-workflows",
      headSha: HEAD_SHA,
      languages: '["actions"]',
      budgetDir: tempDir,
      fetchImpl: async () =>
        mockResponse({
          status: 200,
          limit: "1000",
          remaining: "900",
          resource: "unexpected-resource",
          body: [],
        }),
    });
    const budgetLog = readFileSync(
      path.join(tempDir, "api-budget", "github-token"),
      "utf8",
    );
    assert.match(
      budgetLog,
      /^200 1000 900 500 1797800000 na repos\/\{repo\}\/\{x\}\/\{x\}\n$/u,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("main writes should-run, skip-reason, and matrix outputs for forced runs", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolve-codeql-main-"));
  const outputPath = path.join(tempDir, "github-output");
  const summaryPath = path.join(tempDir, "step-summary");
  try {
    await main({
      REPOSITORY: "melodic-software/ci-workflows",
      HEAD_SHA: HEAD_SHA,
      LANGUAGES: '["go","python"]',
      FORCE: "true",
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
    });
    const output = readFileSync(outputPath, "utf8");
    assert.match(output, /^should-run=true$/mu);
    assert.match(output, /^skip-reason=forced$/mu);
    assert.match(
      output,
      /^matrix=\{"include":\[\{"language":"go","build_mode":"autobuild"\},\{"language":"python","build_mode":"none"\}\]\}$/mu,
    );
    const summary = readFileSync(summaryPath, "utf8");
    assert.match(summary, /should-run=true skip-reason=forced/u);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
