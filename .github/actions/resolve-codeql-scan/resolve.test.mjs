import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildMatrix,
  deriveCodeqlLanguages,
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

for (const [status, message] of [
  [
    403,
    "Advanced Security must be enabled for this repository to use code scanning.",
  ],
  [403, "Code scanning is not enabled for this repository."],
  [
    404,
    "Advanced Security must be enabled for this repository to use code scanning.",
  ],
  [404, "Code scanning is not enabled for this repository."],
  [404, "Code security is disabled for this repository."],
]) {
  test(`skips with code-security-unavailable on HTTP ${status} (${message})`, async () => {
    const result = await resolveCodeqlScan({
      token: "test-token",
      repository: "example/private-repo",
      headSha: HEAD_SHA,
      languages: '["actions"]',
      now: () => NOW_MS,
      fetchImpl: async () =>
        mockResponse({
          status,
          remaining: "4200",
          body: { message },
        }),
    });
    assert.equal(result.shouldRun, false);
    assert.equal(result.skipReason, "code-security-unavailable");
    assert.equal(result.rateLimitRemaining, 4200);
  });
}

test("treats genuine 404 'no analysis found' as no-prior-analysis with shouldRun=true", async () => {
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    headSha: HEAD_SHA,
    languages: '["actions"]',
    now: () => NOW_MS,
    fetchImpl: async () =>
      mockResponse({
        status: 404,
        remaining: "4200",
        body: { message: "no analysis found" },
      }),
  });
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "no-prior-analysis");
});

test("throws on unrelated HTTP 403 permission error without leaking token", async () => {
  await assert.rejects(
    () =>
      resolveCodeqlScan({
        token: "secret-403-token",
        repository: "melodic-software/ci-workflows",
        headSha: HEAD_SHA,
        languages: '["actions"]',
        fetchImpl: async () =>
          mockResponse({
            status: 403,
            remaining: "4000",
            body: { message: "Resource not accessible by integration" },
          }),
      }),
    (error) => {
      assert.match(error.message, /HTTP 403/u);
      assert.doesNotMatch(error.message, /secret-403-token/u);
      return true;
    },
  );
});

test("uses custom defaultBranch in analyses query and defaults to main when omitted", async () => {
  const seenUrls = [];
  for (const [input, expectedRef] of [
    [undefined, "refs/heads/main"],
    ["", "refs/heads/main"],
    ["master", "refs/heads/master"],
    ["refs/heads/trunk", "refs/heads/trunk"],
    ["release/v2", "refs/heads/release/v2"],
    ["release+stable", "refs/heads/release%2Bstable"],
    ["développement", "refs/heads/d%C3%A9veloppement"],
  ]) {
    await resolveCodeqlScan({
      token: "test-token",
      repository: "example/repo",
      headSha: HEAD_SHA,
      languages: '["actions"]',
      defaultBranch: input,
      now: () => NOW_MS,
      fetchImpl: async (url) => {
        seenUrls.push(url);
        return mockResponse({ status: 200, body: [] });
      },
    });
    assert.equal(
      seenUrls.at(-1),
      `https://api.github.com/repos/example/repo/code-scanning/analyses?ref=${expectedRef}&per_page=100`,
    );
  }
});

test("rejects unsafe defaultBranch values before calling fetch", async () => {
  let fetchCalled = false;
  for (const badBranch of [
    "main?extra=1",
    "../escape",
    "bad branch",
    "a//b",
    "/leading",
    "trailing/",
    ".hidden",
    "main.lock",
    "feature@{1}",
    "@",
    "bad~1",
    "bad^2",
    "bad:ref",
    "bad*glob",
    "bad[0]",
    "bad\\slash",
    "bad\x01ctrl",
  ]) {
    await assert.rejects(
      () =>
        resolveCodeqlScan({
          token: "test-token",
          repository: "example/repo",
          headSha: HEAD_SHA,
          languages: '["actions"]',
          defaultBranch: badBranch,
          fetchImpl: async () => {
            fetchCalled = true;
            return mockResponse();
          },
        }),
      /default-branch/u,
    );
  }
  assert.equal(fetchCalled, false);
});

test("main reads DEFAULT_BRANCH and OPTIONS_JSON and action.yml stays within maxActionInputs", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolve-codeql-opt-"));
  const outputPath = path.join(tempDir, "github-output");
  try {
    const result = await main({
      REPOSITORY: "example/repo",
      HEAD_SHA: HEAD_SHA,
      LANGUAGES: '["actions"]',
      OPTIONS_JSON: JSON.stringify({
        force: true,
        "default-branch": "master",
      }),
      GITHUB_OUTPUT: outputPath,
    });
    assert.equal(result.shouldRun, true);
    assert.equal(result.skipReason, "forced");

    const actionYml = readFileSync(
      path.join(import.meta.dirname, "action.yml"),
      "utf8",
    );
    assert.match(actionYml, /^\s{2}default-branch:/mu);
    const inputsBlock = actionYml.split(/^inputs:\r?\n/mu)[1].split(/^\S/mu)[0];
    const inputCount = [...inputsBlock.matchAll(/^ {2}[a-z0-9-]+:/gmu)].length;
    assert.ok(
      inputCount <= 7,
      `expected <= 7 inputs in resolve-codeql-scan/action.yml, got ${inputCount}`,
    );

    await assert.rejects(
      () =>
        main({
          REPOSITORY: "example/repo",
          HEAD_SHA: HEAD_SHA,
          LANGUAGES: '["actions"]',
          OPTIONS_JSON: JSON.stringify({ token: "leaked-secret" }),
        }),
      /Secret input "token"/u,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

function mockRawResponse({
  status = 200,
  text = "",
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
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

test("deriveCodeqlLanguages maps checks.languages deterministically and always includes actions", () => {
  assert.deepEqual(deriveCodeqlLanguages([]), ["actions"]);
  assert.deepEqual(deriveCodeqlLanguages(["shell", "markdown", "yaml"]), [
    "actions",
  ]);
  assert.deepEqual(
    deriveCodeqlLanguages([
      "typescript",
      "javascript",
      "python",
      "go",
      "dotnet",
      "shell",
    ]),
    ["actions", "csharp", "go", "javascript-typescript", "python"],
  );
});

test("resolves checks.codeql languages and thresholds from automation.json when languages is omitted or auto", async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolve-codeql-cfg-"));
  try {
    for (const rawLang of ["", "auto"]) {
      const seenRequests = [];
      const result = await resolveCodeqlScan({
        token: "test-token",
        repository: "melodic-software/example",
        headSha: HEAD_SHA,
        languages: rawLang,
        budgetDir: tempDir,
        now: () => NOW_MS,
        fetchImpl: async (url, init) => {
          seenRequests.push({ url, headers: init.headers });
          if (url.includes("/contents/automation.json")) {
            return mockRawResponse({
              status: 200,
              text: JSON.stringify({
                schemaVersion: 1,
                checks: {
                  languages: ["python"],
                  codeql: {
                    languages: ["actions", "go"],
                    minRateLimitRemaining: 1200,
                    maxAgeDays: 3,
                  },
                },
              }),
            });
          }
          return mockResponse({
            status: 200,
            remaining: "1100",
            limit: "5000",
            body: [],
          });
        },
      });
      assert.equal(seenRequests.length, 2);
      assert.equal(
        seenRequests[0].url,
        "https://api.github.com/repos/melodic-software/example/contents/automation.json?ref=main",
      );
      assert.equal(
        seenRequests[0].headers.Accept,
        "application/vnd.github.raw+json",
      );
      assert.equal(result.shouldRun, false);
      assert.equal(result.skipReason, "rate-limit-budget");
      assert.deepEqual(result.matrix, {
        include: [
          { language: "actions", build_mode: "none" },
          { language: "go", build_mode: "autobuild" },
        ],
      });
    }
    const budgetLog = readFileSync(
      path.join(tempDir, "api-budget", "github-token"),
      "utf8",
    );
    assert.match(budgetLog, /repos\/\{repo\}\/contents\/\{x\}/u);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("explicit caller thresholds override checks.codeql values from automation.json", async () => {
  const twoDaysAgo = new Date(NOW_MS - 2 * 86_400_000).toISOString();
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/example",
    headSha: HEAD_SHA,
    languages: "",
    minRateLimitRemaining: "500",
    maxAgeDays: "1",
    now: () => NOW_MS,
    fetchImpl: async (url) => {
      if (url.includes("/contents/automation.json")) {
        return mockRawResponse({
          status: 200,
          text: JSON.stringify({
            schemaVersion: 1,
            checks: {
              codeql: {
                languages: ["actions"],
                minRateLimitRemaining: 2000,
                maxAgeDays: 14,
              },
            },
          }),
        });
      }
      return mockResponse({
        status: 200,
        remaining: "800",
        body: [
          {
            category: "/language:actions",
            commit_sha: HEAD_SHA,
            created_at: twoDaysAgo,
          },
        ],
      });
    },
  });
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "stale-analysis");
});

test("derives CodeQL languages from checks.languages and falls back to .github/automation.json on 404", async () => {
  const seenUrls = [];
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/example",
    headSha: HEAD_SHA,
    languages: "",
    force: "true",
    defaultBranch: "release/v1",
    fetchImpl: async (url) => {
      seenUrls.push(url);
      if (url.includes("/contents/automation.json")) {
        return mockRawResponse({
          status: 404,
          text: '{"message":"Not Found"}',
        });
      }
      return mockRawResponse({
        status: 200,
        text: JSON.stringify({
          schemaVersion: 1,
          checks: {
            languages: ["typescript", "dotnet", "python", "javascript"],
          },
        }),
      });
    },
  });
  assert.deepEqual(seenUrls, [
    "https://api.github.com/repos/melodic-software/example/contents/automation.json?ref=release/v1",
    "https://api.github.com/repos/melodic-software/example/contents/.github/automation.json?ref=release/v1",
  ]);
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "forced");
  assert.deepEqual(result.matrix, {
    include: [
      { language: "actions", build_mode: "none" },
      { language: "csharp", build_mode: "none" },
      { language: "javascript-typescript", build_mode: "none" },
      { language: "python", build_mode: "none" },
    ],
  });
});

test("defaults to [actions] when neither automation.json nor .github/automation.json exists", async () => {
  const result = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/no-config",
    headSha: HEAD_SHA,
    languages: "",
    force: "true",
    fetchImpl: async () => mockRawResponse({ status: 404, text: "{}" }),
  });
  assert.equal(result.shouldRun, true);
  assert.equal(result.skipReason, "forced");
  assert.deepEqual(result.matrix, {
    include: [{ language: "actions", build_mode: "none" }],
  });
});

test("rejects invalid JSON, unsupported checks.codeql languages, non-404 contents errors, and missing token on auto resolution", async () => {
  await assert.rejects(
    () =>
      resolveCodeqlScan({
        token: "test-token",
        repository: "melodic-software/bad-json",
        headSha: HEAD_SHA,
        languages: "",
        fetchImpl: async () =>
          mockRawResponse({ status: 200, text: "{not valid json" }),
      }),
    /not valid JSON/u,
  );

  await assert.rejects(
    () =>
      resolveCodeqlScan({
        token: "test-token",
        repository: "melodic-software/bad-lang",
        headSha: HEAD_SHA,
        languages: "",
        fetchImpl: async () =>
          mockRawResponse({
            status: 200,
            text: JSON.stringify({
              checks: { codeql: { languages: ["rust"] } },
            }),
          }),
      }),
    /unsupported CodeQL language/u,
  );

  await assert.rejects(
    () =>
      resolveCodeqlScan({
        token: "super-secret-contents-token",
        repository: "melodic-software/server-err",
        headSha: HEAD_SHA,
        languages: "",
        fetchImpl: async () => mockRawResponse({ status: 500, text: "{}" }),
      }),
    (error) => {
      assert.match(error.message, /HTTP 500/u);
      assert.doesNotMatch(error.message, /super-secret-contents-token/u);
      return true;
    },
  );

  await assert.rejects(
    () =>
      resolveCodeqlScan({
        token: "",
        repository: "melodic-software/no-token",
        headSha: HEAD_SHA,
        languages: "",
        force: "true",
      }),
    /token is required/u,
  );
});
