import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import temporaryDirectories from "../../scripts/temporary-directories.cjs";
import { isPrivateRepository, selectChangedLanguages } from "./pull-request.mjs";
import { main, resolveCodeqlScan } from "./resolve.mjs";

const { makeTemporaryDirectory } = temporaryDirectories;

const BASE_SHA = "1111111111111111111111111111111111111111";
const HEAD_SHA = "2222222222222222222222222222222222222222";
const EVERY_LANGUAGE = ["actions", "csharp", "go", "javascript-typescript", "python"];

function mockResponse({
  status = 200,
  body = {},
  remaining = "4500",
  limit = "5000",
  used = "500",
  reset = "1797800000",
  resource = "core",
} = {}) {
  const headers = new Headers();
  if (limit !== null) headers.set("x-ratelimit-limit", String(limit));
  if (remaining !== null) headers.set("x-ratelimit-remaining", String(remaining));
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
    async text() {
      return JSON.stringify(body);
    },
  };
}

const prScan = (options) =>
  resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    eventName: "pull_request",
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    repositoryVisibility: "public",
    isPrivate: "false",
    isFork: "false",
    languages: JSON.stringify(EVERY_LANGUAGE),
    ...options,
  });

const scannedLanguages = (result) => result.matrix.include.map(({ language }) => language);

test("isPrivateRepository identifies private and internal repositories cleanly", () => {
  assert.equal(isPrivateRepository("private", "false"), true);
  assert.equal(isPrivateRepository("internal", "false"), true);
  assert.equal(isPrivateRepository("public", "true"), false);
  assert.equal(isPrivateRepository("", "true"), true);
  assert.equal(isPrivateRepository("", "false"), false);
  assert.equal(isPrivateRepository("", ""), false);
});

test("selectChangedLanguages matches touched languages and expands all languages on setup edits", () => {
  assert.deepEqual(selectChangedLanguages(EVERY_LANGUAGE, ["tools/run.py"]), ["python"]);
  assert.deepEqual(selectChangedLanguages(EVERY_LANGUAGE, ["README.md", "scripts/lint.sh"]), []);
  assert.deepEqual(
    selectChangedLanguages(EVERY_LANGUAGE, [".github/codeql/codeql-config.yaml"]),
    EVERY_LANGUAGE,
  );
});

test("pull_request scans only touched CodeQL languages across ahead and diverged diffs", async () => {
  for (const status of ["ahead", "diverged"]) {
    const urls = [];
    const result = await prScan({
      fetchImpl: async (url) => {
        urls.push(url);
        return mockResponse({
          body: {
            status,
            files: [{ filename: "cmd/server.go" }, { filename: "docs/notes.md" }],
          },
        });
      },
    });
    assert.deepEqual(urls, [
      `https://api.github.com/repos/melodic-software/ci-workflows/compare/${BASE_SHA}...${HEAD_SHA}?per_page=1`,
    ]);
    assert.equal(result.shouldRun, true);
    assert.equal(result.skipReason, "pr-changed-files");
    assert.deepEqual(result.matrix, {
      include: [{ language: "go", build_mode: "autobuild" }],
    });
  }
});

test("pull_request includes previous_filename on renames and scans all languages on CodeQL config edits", async () => {
  const renamed = await prScan({
    fetchImpl: async () =>
      mockResponse({
        body: {
          status: "ahead",
          files: [{ filename: "README.txt", previous_filename: "scripts/tool.py" }],
        },
      }),
  });
  assert.equal(renamed.shouldRun, true);
  assert.equal(renamed.skipReason, "pr-changed-files");
  assert.deepEqual(scannedLanguages(renamed), ["python"]);

  const setupChanged = await prScan({
    fetchImpl: async () =>
      mockResponse({
        body: {
          status: "ahead",
          files: [{ filename: ".github/workflows/maintenance-scan-codeql.yml" }],
        },
      }),
  });
  assert.equal(setupChanged.shouldRun, true);
  assert.equal(setupChanged.skipReason, "pr-changed-files");
  assert.deepEqual(scannedLanguages(setupChanged), EVERY_LANGUAGE);
});

test("pull_request skips cleanly when no CodeQL-analyzed languages changed or diff is empty", async () => {
  for (const body of [
    { status: "ahead", files: [{ filename: "README.md" }, { filename: "scripts/check.sh" }] },
    { status: "identical", files: [] },
    { status: "behind", files: [] },
  ]) {
    const result = await prScan({
      fetchImpl: async () => mockResponse({ body }),
    });
    assert.equal(result.shouldRun, false);
    assert.equal(result.skipReason, "no-changed-codeql-files");
    assert.deepEqual(result.matrix, { include: [] });
  }
});

test("skips private and internal repositories cleanly without API calls on PR and scheduled runs", async () => {
  for (const variant of [
    { repositoryVisibility: "private", isPrivate: "false", eventName: "pull_request" },
    { repositoryVisibility: "internal", isPrivate: "false", eventName: "pull_request" },
    { repositoryVisibility: "", isPrivate: "true", eventName: "pull_request" },
    { repositoryVisibility: "private", isPrivate: "true", eventName: "schedule", force: "true" },
  ]) {
    let fetchCalled = false;
    const result = await prScan({
      ...variant,
      fetchImpl: async () => {
        fetchCalled = true;
        return mockResponse();
      },
    });
    assert.equal(fetchCalled, false);
    assert.equal(result.shouldRun, false);
    assert.equal(result.skipReason, "private-repository");
    assert.deepEqual(result.matrix, { include: [] });
  }
});

test("skips fork pull requests cleanly without calling the API", async () => {
  let fetchCalled = false;
  const result = await prScan({
    isFork: "true",
    fetchImpl: async () => {
      fetchCalled = true;
      return mockResponse();
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(result.shouldRun, false);
  assert.equal(result.skipReason, "fork-pull-request");
  assert.deepEqual(result.matrix, { include: [] });
});

test("pull_request fails open on truncated or unavailable comparisons and honors rate-limit budget", async () => {
  for (const responseSpec of [
    { status: 404, body: { message: "Not Found" } },
    { status: 422, body: { message: "No common ancestor" } },
    {
      status: 200,
      body: {
        status: "ahead",
        files: Array.from({ length: 300 }, () => ({ filename: "README.md" })),
      },
    },
  ]) {
    const result = await prScan({
      fetchImpl: async () => mockResponse(responseSpec),
    });
    assert.equal(result.shouldRun, true);
    assert.equal(result.skipReason, "unknown-changes");
    assert.deepEqual(scannedLanguages(result), EVERY_LANGUAGE);
  }

  const lowQuota = await prScan({
    minRateLimitRemaining: "2000",
    fetchImpl: async () =>
      mockResponse({ remaining: "1500", body: { status: "ahead", files: [] } }),
  });
  assert.equal(lowQuota.shouldRun, false);
  assert.equal(lowQuota.skipReason, "rate-limit-budget");
});

test("pull_request validates baseSha and throws on unexpected compare errors without leaking token", async () => {
  await assert.rejects(() => prScan({ baseSha: "" }), /base-sha is required/u);
  await assert.rejects(() => prScan({ baseSha: "../escape" }), /base-sha is invalid/u);

  await assert.rejects(
    () =>
      prScan({
        token: "secret-pr-token",
        fetchImpl: async () => mockResponse({ status: 500, body: { message: "Server Error" } }),
      }),
    (error) => {
      assert.match(error.message, /HTTP 500/u);
      assert.doesNotMatch(error.message, /secret-pr-token/u);
      return true;
    },
  );
});

test("main passes PR and visibility options via OPTIONS_JSON and writes outputs", async () => {
  const tempDir = makeTemporaryDirectory("resolve-codeql-pr-main-");
  const outputPath = path.join(tempDir, "github-output");
  const result = await main({
    REPOSITORY: "melodic-software/private-repo",
    HEAD_SHA,
    LANGUAGES: '["actions","python"]',
    OPTIONS_JSON: JSON.stringify({
      "event-name": "pull_request",
      "base-sha": BASE_SHA,
      "repository-visibility": "private",
      "is-private": "true",
      "is-fork": "false",
    }),
    GITHUB_OUTPUT: outputPath,
  });
  assert.equal(result.shouldRun, false);
  assert.equal(result.skipReason, "private-repository");
  const output = readFileSync(outputPath, "utf8");
  assert.match(output, /^should-run=false$/mu);
  assert.match(output, /^skip-reason=private-repository$/mu);
});

test("weekly refresh with max-age-days=6 rescans an unchanged analysis aged 7 days minus 10 minutes", async () => {
  const nowMs = Date.parse("2026-12-28T07:15:00Z");
  const dayMs = 86_400_000;
  const tenMinutesMs = 600_000;
  const setupCommit = {
    commit: { committer: { date: new Date(nowMs - 30 * dayMs).toISOString() } },
  };
  const makeFetch = (ageMs) => async (url) => {
    if (url.includes("/commits?")) return mockResponse({ body: [setupCommit] });
    return mockResponse({
      body: [
        {
          category: "/language:actions",
          commit_sha: HEAD_SHA,
          created_at: new Date(nowMs - ageMs).toISOString(),
        },
      ],
    });
  };

  const day7 = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    eventName: "schedule",
    headSha: HEAD_SHA,
    repositoryVisibility: "public",
    languages: '["actions"]',
    maxAgeDays: "6",
    now: () => nowMs,
    fetchImpl: makeFetch(7 * dayMs - tenMinutesMs),
  });
  assert.equal(day7.shouldRun, true);
  assert.equal(day7.skipReason, "stale-analysis");

  const day6 = await resolveCodeqlScan({
    token: "test-token",
    repository: "melodic-software/ci-workflows",
    eventName: "schedule",
    headSha: HEAD_SHA,
    repositoryVisibility: "public",
    languages: '["actions"]',
    maxAgeDays: "6",
    now: () => nowMs,
    fetchImpl: makeFetch(6 * dayMs - tenMinutesMs),
  });
  assert.equal(day6.shouldRun, false);
  assert.equal(day6.skipReason, "unchanged-within-freshness-window");
});

test("CodeQL reusable and caller workflows enforce private skip, PR trigger, weekly refresh, and cache hygiene", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  const reusable = readFileSync(
    path.join(repoRoot, ".github", "workflows", "maintenance-scan-codeql.yml"),
    "utf8",
  );
  const caller = readFileSync(
    path.join(repoRoot, ".github", "workflows", "maintenance-scan-codeql-caller.yml"),
    "utf8",
  );

  assert.match(reusable, /github\.event\.repository\.private != true/u);
  assert.match(reusable, /github\.event\.pull_request\.head\.sha/u);
  assert.match(reusable, /"event-name":\{2\}/u);
  assert.match(reusable, /"base-sha":\{3\}/u);
  assert.match(reusable, /cache-mode: none/u);
  assert.match(reusable, /github\/codeql-action\/init@[0-9a-f]{40}/u);

  assert.match(caller, /^\s*pull_request:/mu);
  assert.match(caller, /cron:\s*"15 7 \* \* \*"/u);
  assert.match(caller, /max-age-days:\s*"6"/u);
  assert.match(
    caller,
    /group:\s*\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.event\.pull_request\.number \|\| github\.run_id\s*\}\}/u,
  );
  assert.match(caller, /cancel-in-progress:\s*true/u);
});
