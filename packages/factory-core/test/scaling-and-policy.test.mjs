import assert from "node:assert/strict";
import { test } from "node:test";

import {
  allocateWipSlots,
  assertSoundBotTriage,
  classifyBotThread,
  DEFAULT_MAX_RETRIES,
  detectProtectedDomains,
  evaluateConwipReplenishment,
  GITHUB_PR_COMMITS_REST_CAP,
  GITHUB_PR_FILES_CAP,
  isRetryableResponse,
  PROTECTED_TRIAGE_DOMAINS,
  paginatePullCommits,
  paginatePullFiles,
  parseNextLink,
  parseRateLimitDelayMs,
  SoundnessViolationError,
  scoreMergeRisk,
  shouldSkipSpecVerify,
  triageBotThreads,
  withBoundedRetry,
} from "../src/index.mjs";

const shaOf = (n) => n.toString(16).padStart(40, "0");

test("parseNextLink extracts rel=next URL from RFC 8288 Link headers", () => {
  assert.equal(parseNextLink(null), null);
  assert.equal(
    parseNextLink(
      '<https://api.github.com/repos/a/b/pulls/1/files?page=2>; rel="next", <https://api.github.com/repos/a/b/pulls/1/files?page=5>; rel="last"',
    ),
    "https://api.github.com/repos/a/b/pulls/1/files?page=2",
  );
  assert.equal(
    parseNextLink(
      '<https://api.github.com/repos/a/b/pulls/1/files?page=1>; rel="prev"',
    ),
    null,
  );
});

test("paginatePullFiles paginates cleanly and surfaces fail-closed truncation at the 3,000-file REST cap", async () => {
  assert.equal(GITHUB_PR_FILES_CAP, 3000);

  const small = await paginatePullFiles({
    perPage: 2,
    fetchPage: async ({ page }) => {
      if (page === 1) {
        return {
          items: [
            {
              filename: "a.mjs",
              status: "modified",
              additions: 3,
              deletions: 1,
              changes: 4,
            },
            {
              filename: "b.mjs",
              status: "added",
              additions: 10,
              deletions: 0,
              changes: 10,
            },
          ],
          nextUrl: "https://api.example/page=2",
        };
      }
      return {
        items: [
          {
            filename: "c.mjs",
            status: "removed",
            additions: 0,
            deletions: 5,
            changes: 5,
          },
        ],
        nextUrl: null,
      };
    },
  });
  assert.equal(small.totalCount, 3);
  assert.equal(small.pagesFetched, 2);
  assert.equal(small.capReached, false);
  assert.equal(small.truncated, false);

  const capped = await paginatePullFiles({
    perPage: 100,
    maxFiles: GITHUB_PR_FILES_CAP,
    expectedTotalFiles: 3120,
    fetchPage: async ({ page, perPage }) => ({
      items: Array.from({ length: perPage }, (_, idx) => ({
        filename: `dir/file-${(page - 1) * perPage + idx}.mjs`,
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
      })),
      nextUrl: `https://api.example/files?page=${page + 1}`,
    }),
  });
  assert.equal(capped.totalCount, 3000);
  assert.equal(capped.pagesFetched, 30);
  assert.equal(capped.capReached, true);
  assert.equal(capped.truncated, true);
});

test("paginatePullCommits switches to cursor pagination when commits exceed the 250-commit REST cap", async () => {
  assert.equal(GITHUB_PR_COMMITS_REST_CAP, 250);

  const restOnly = await paginatePullCommits({
    perPage: 100,
    expectedTotalCommits: 260,
    fetchPage: async ({ page, perPage }) => ({
      items: Array.from({ length: page === 3 ? 50 : perPage }, (_, idx) => ({
        sha: shaOf((page - 1) * perPage + idx + 1),
        message: `commit ${idx}`,
      })),
      nextUrl: page < 3 ? `https://api.example/commits?page=${page + 1}` : null,
    }),
  });
  assert.equal(restOnly.totalCount, 250);
  assert.equal(restOnly.usedCursorPagination, false);
  assert.equal(restOnly.truncated, true);

  const viaCursor = await paginatePullCommits({
    expectedTotalCommits: 310,
    fetchCursorPage: async (afterCursor) => {
      const batch = afterCursor === null ? 0 : Number(afterCursor);
      const count = batch === 3 ? 10 : 100;
      return {
        items: Array.from({ length: count }, (_, idx) => ({
          sha: shaOf(batch * 100 + idx + 1),
          message: `cursor commit ${batch}-${idx}`,
        })),
        hasNextPage: batch < 3,
        endCursor: batch < 3 ? String(batch + 1) : null,
      };
    },
  });
  assert.equal(viaCursor.totalCount, 310);
  assert.equal(viaCursor.pagesFetched, 4);
  assert.equal(viaCursor.usedCursorPagination, true);
  assert.equal(viaCursor.truncated, false);
});

test("withBoundedRetry enforces max_retries=3 keyed to x-ratelimit-reset / retry-after and never retries 401/404", async () => {
  assert.equal(DEFAULT_MAX_RETRIES, 3);
  assert.equal(isRetryableResponse(429), true);
  assert.equal(isRetryableResponse(503), true);
  assert.equal(
    isRetryableResponse(403, { "x-ratelimit-remaining": "0" }),
    true,
  );
  assert.equal(
    isRetryableResponse(403, { "x-ratelimit-remaining": "4999" }),
    false,
  );
  assert.equal(isRetryableResponse(404), false);

  const nowMs = 1_700_000_000_000;
  const resetPlan = parseRateLimitDelayMs(
    { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000010" },
    { attempt: 1, nowMs, maxDelayMs: 60_000 },
  );
  assert.equal(resetPlan.source, "x-ratelimit-reset");
  assert.equal(resetPlan.delayMs, 11_000);
  assert.equal(resetPlan.exceedsBudget, false);

  const sleeps = [];
  let calls = 0;
  const recovered = await withBoundedRetry(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor((nowMs + 4000) / 1000)),
          },
          message: "primary rate limit",
        };
      }
      if (calls === 2) {
        throw {
          status: 429,
          headers: { "retry-after": "2" },
          message: "secondary rate limit",
        };
      }
      return "ok-value";
    },
    {
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  assert.equal(recovered.ok, true);
  if (recovered.ok) {
    assert.equal(recovered.value.value, "ok-value");
    assert.equal(recovered.value.attempts, 3);
    assert.deepEqual(sleeps, [5000, 2000]);
  }

  let exhaustCalls = 0;
  const exhausted = await withBoundedRetry(
    async () => {
      exhaustCalls += 1;
      throw { status: 503, message: "upstream unavailable" };
    },
    {
      maxRetries: 3,
      sleep: async () => {},
    },
  );
  assert.equal(exhaustCalls, 4);
  assert.equal(exhausted.ok, false);
  if (!exhausted.ok) {
    assert.equal(exhausted.error.code, "infra");
    assert.equal(exhausted.error.retryable, true);
  }

  const overBudget = await withBoundedRetry(
    async () => {
      throw {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor((nowMs + 3_600_000) / 1000)),
        },
        message: "hourly limit exhausted",
      };
    },
    { now: () => nowMs, maxDelayMs: 30_000, sleep: async () => {} },
  );
  assert.equal(overBudget.ok, false);
  if (!overBudget.ok) {
    assert.equal(overBudget.error.code, "rate-limit");
  }

  let authCalls = 0;
  const authDenied = await withBoundedRetry(
    async () => {
      authCalls += 1;
      throw { status: 401, message: "bad credentials" };
    },
    { sleep: async () => {} },
  );
  assert.equal(authCalls, 1);
  assert.equal(authDenied.ok, false);
  if (!authDenied.ok) {
    assert.equal(authDenied.error.code, "auth");
    assert.equal(authDenied.error.retryable, false);
  }
});

test("allocateWipSlots assigns dynamic slots honoring bypass labels, priority, blocked counts, and CONWIP", () => {
  const allocation = allocateWipSlots({
    maxConcurrent: 3,
    activeWork: [{ issueNumber: 50, slotId: "slot-1" }],
    conwip: { lowWater: 10, highWater: 25, bypassLabels: ["main-red"] },
    candidates: [
      { number: 50, priority: "critical", labels: ["main-red"] },
      { number: 12, priority: "low", labels: ["main-red"] },
      { number: 15, priority: "high", labels: [], blockedByCount: 1 },
      { number: 20, priority: "high", labels: [] },
      { number: 18, priority: "medium", labels: [] },
    ],
  });
  assert.equal(allocation.availableSlots, 2);
  assert.equal(allocation.saturated, false);
  assert.equal(allocation.conwipState, "below-low");
  assert.deepEqual(
    allocation.assignments.map((a) => [
      a.slotId,
      a.issueNumber,
      a.bypassedConwip,
    ]),
    [
      ["slot-2", 12, true],
      ["slot-3", 20, false],
    ],
  );

  const plan = evaluateConwipReplenishment({
    readyCount: 6,
    lowWater: 10,
    highWater: 25,
  });
  assert.equal(plan.shouldReplenish, true);
  assert.equal(plan.targetBatchSize, 19);
  assert.equal(plan.state, "below-low");
});

test("scoreMergeRisk and shouldSkipSpecVerify stay deterministic by default and fail closed on truncation", () => {
  const docsOnly = [
    { filename: "docs/guide.md", additions: 12, deletions: 4, changes: 16 },
    { filename: ".changes/note.md", additions: 3, deletions: 0, changes: 3 },
  ];
  const lowRisk = scoreMergeRisk({ files: docsOnly });
  assert.equal(lowRisk.tier, "low");
  assert.equal(lowRisk.score, 0);
  assert.equal(lowRisk.escalateToLlm, false);
  assert.equal(shouldSkipSpecVerify({ files: docsOnly }).skip, true);

  const secChange = [
    {
      filename: ".github/workflows/factory-pr-pipeline.yml",
      additions: 80,
      deletions: 10,
      changes: 90,
    },
    {
      filename: "src/auth/token-broker.mjs",
      additions: 40,
      deletions: 5,
      changes: 45,
    },
  ];
  const secRisk = scoreMergeRisk({
    files: secChange,
    escalateOn: ["security-path", "billing"],
  });
  assert.equal(secRisk.escalateToLlm, true);
  assert.ok(secRisk.signals.some((s) => s.id === "security-path"));
  assert.equal(shouldSkipSpecVerify({ files: secChange }).skip, false);

  const truncatedRisk = scoreMergeRisk({
    files: docsOnly,
    filesTruncated: true,
  });
  assert.equal(truncatedRisk.escalateToLlm, true);
  assert.equal(truncatedRisk.truncated, true);
  assert.equal(
    shouldSkipSpecVerify({ files: docsOnly, filesTruncated: true }).skip,
    false,
  );

  for (const sensitiveDoc of [
    ".github/prompts/spec-verify.md",
    "CLAUDE.md",
    "AGENTS.md",
    ".claude/rules/security.md",
    "plugins/review/SKILL.md",
  ]) {
    const decision = shouldSkipSpecVerify({
      files: [{ filename: sensitiveDoc }],
    });
    assert.equal(
      decision.skip,
      false,
      `${sensitiveDoc} must never skip spec-verify`,
    );
  }
});

test("bugbot-triage 3-way classifier never auto-dismisses security, privacy, auth, migration, or concurrency threads", () => {
  assert.deepEqual(
    [...PROTECTED_TRIAGE_DOMAINS],
    ["security", "privacy", "auth", "migration", "concurrency"],
  );

  const protectedCases = [
    {
      id: "t-sec",
      path: "src/parser.mjs",
      body: "nit: possible XSS injection vector",
      domain: "security",
    },
    {
      id: "t-priv",
      path: "src/logs.mjs",
      body: "minor style: PII email logged in telemetry",
      domain: "privacy",
    },
    {
      id: "t-auth",
      path: "src/auth/rbac.mjs",
      body: "nit: check OAuth token scope",
      domain: "auth",
    },
    {
      id: "t-mig",
      path: "db/migrations/001.sql",
      body: "style only: irreversible schema rollback",
      domain: "migration",
    },
    {
      id: "t-conc",
      path: "src/queue.mjs",
      body: "nit: potential race condition on mutex lock",
      domain: "concurrency",
    },
    {
      id: "t-plurals-sec",
      path: "src/cfg.mjs",
      body: "nit: leaks secrets, credentials, vulnerabilities, privileges, and unsanitized input",
      domain: "security",
    },
    {
      id: "t-plurals-mig",
      path: "src/db.mjs",
      body: "nit: breaks migrations, migrator, and rollbacks",
      domain: "migration",
    },
    {
      id: "t-inflected-sec",
      path: "src/SecurityConfig.ts",
      body: "nit: securing injectable vulns in sanitizer while traversing securely",
      domain: "security",
    },
    {
      id: "t-inflected-priv",
      path: "src/anonymizer.ts",
      body: "nit: redactor skips anonymizing field",
      domain: "privacy",
    },
    {
      id: "t-inflected-auth",
      path: "src/SessionStore.ts",
      body: "nit: AuthService and TokenProvider authenticating session_id via authenticator",
      domain: "auth",
    },
    {
      id: "t-inflected-conc",
      path: "src/MutexGuard.ts",
      body: "nit: lockfile updated concurrently and atomically without idempotence or reentrance",
      domain: "concurrency",
    },
    {
      id: "t-cwe-only",
      path: "src/view.ts",
      body: "nit: CWE-79 finding",
      domain: "security",
    },
  ];

  for (const item of protectedCases) {
    assert.ok(
      detectProtectedDomains({ path: item.path, body: item.body }).includes(
        item.domain,
      ),
    );
    const outdatedDecision = classifyBotThread({
      id: item.id,
      authorLogin: "review-bot[bot]",
      authorType: "Bot",
      body: item.body,
      path: item.path,
      isOutdated: true,
      resolved: false,
      severity: "nit",
    });
    assert.notEqual(outdatedDecision.disposition, "auto-resolve");
    assert.equal(outdatedDecision.disposition, "escalate-human");
    assert.equal(outdatedDecision.autoResolveBlockedByInvariant, true);
  }

  for (const [text, expectedDomain] of [
    ["SessionStore.ts", "auth"],
    ["session_id", "auth"],
    ["AuthService", "auth"],
    ["TokenProvider", "auth"],
    ["tokenize", "auth"],
    ["authorizer", "auth"],
    ["impersonating", "auth"],
    ["SecurityConfig", "security"],
    ["privileging", "security"],
    ["injector", "security"],
    ["CWE-79", "security"],
    ["CWE 89", "security"],
    ["MutexGuard", "concurrency"],
    ["lockfile", "concurrency"],
    ["locker", "concurrency"],
  ]) {
    assert.ok(
      detectProtectedDomains({ path: text, body: "" }).includes(expectedDomain),
      `expected ${text} to match protected domain ${expectedDomain}`,
    );
  }
  assert.deepEqual(
    detectProtectedDomains({
      path: "src/post.ts",
      body: "nit: rename author and authors variables",
    }),
    [],
  );

  const activeCweDecision = classifyBotThread({
    id: "t-cwe-active",
    authorLogin: "review-bot[bot]",
    authorType: "Bot",
    isBot: true,
    category: "CWE-79",
    path: "src/view.ts",
    body: "nit: see CWE-79",
    isOutdated: false,
    resolved: false,
    severity: "info",
  });
  assert.equal(activeCweDecision.disposition, "fix-required");
  assert.deepEqual(activeCweDecision.protectedDomains, ["security"]);
  assert.equal(activeCweDecision.autoResolveBlockedByInvariant, true);

  const summary = triageBotThreads([
    {
      id: "t-nit",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "nit: prefer const for formatting",
      path: "src/util.mjs",
      isOutdated: false,
      resolved: false,
      severity: "nit",
    },
    {
      id: "t-bug",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "Null pointer when array is empty",
      path: "src/util.mjs",
      isOutdated: false,
      resolved: false,
      severity: "warning",
    },
    {
      id: "t-human",
      authorLogin: "alice",
      authorType: "User",
      body: "nit: rename variable",
      path: "src/util.mjs",
      isOutdated: true,
      resolved: false,
      severity: "nit",
    },
    {
      id: "t-sec-active",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "Missing CSRF token verification",
      path: "src/http.mjs",
      isOutdated: false,
      resolved: false,
      severity: "warning",
    },
    {
      id: "t-bug-formatting-word",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "Date formatting crashes on leap day inputs",
      path: "src/date.mjs",
      isOutdated: false,
      resolved: false,
    },
    {
      id: "t-outdated-bug",
      authorLogin: "bugbot[bot]",
      authorType: "Bot",
      body: "Buffer offset overflows when header length exceeds 4096",
      path: "src/net.mjs",
      isOutdated: true,
      resolved: false,
    },
  ]);

  assert.deepEqual(summary.autoResolveIds, ["t-nit"]);
  assert.deepEqual(summary.fixRequiredIds, [
    "t-bug",
    "t-sec-active",
    "t-bug-formatting-word",
  ]);
  assert.deepEqual(summary.escalateHumanIds, ["t-human", "t-outdated-bug"]);

  assert.throws(
    () =>
      assertSoundBotTriage({
        threadId: "forged",
        disposition: "auto-resolve",
        reason: "forged",
        protectedDomains: ["security"],
        autoResolveBlockedByInvariant: false,
      }),
    SoundnessViolationError,
  );
});
