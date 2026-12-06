import assert from "node:assert/strict";
import { test } from "node:test";

import { SoundnessViolationError } from "../../shared/result.ts";
import {
  assertSoundBotTriage,
  classifyBotThread,
  detectProtectedDomains,
  PROTECTED_TRIAGE_DOMAINS,
  triageBotThreads,
} from "./index.mjs";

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
      domain: /** @type {const} */ ("security"),
    },
    {
      id: "t-priv",
      path: "src/logs.mjs",
      body: "minor style: PII email logged in telemetry",
      domain: /** @type {const} */ ("privacy"),
    },
    {
      id: "t-auth",
      path: "src/auth/rbac.mjs",
      body: "nit: check OAuth token scope",
      domain: /** @type {const} */ ("auth"),
    },
    {
      id: "t-mig",
      path: "db/migrations/001.sql",
      body: "style only: irreversible schema rollback",
      domain: /** @type {const} */ ("migration"),
    },
    {
      id: "t-conc",
      path: "src/queue.mjs",
      body: "nit: potential race condition on mutex lock",
      domain: /** @type {const} */ ("concurrency"),
    },
    {
      id: "t-inflected-sec",
      path: "src/Sanitizer.ts",
      body: "nit: securing injectable vulns in sanitizer while traversing securely",
      domain: /** @type {const} */ ("security"),
    },
    {
      id: "t-inflected-priv",
      path: "src/anonymizer.ts",
      body: "nit: redactor skips anonymizing field",
      domain: /** @type {const} */ ("privacy"),
    },
    {
      id: "t-inflected-auth",
      path: "src/SessionStore.ts",
      body: "nit: AuthService and TokenProvider authenticating session_id via authenticator",
      domain: /** @type {const} */ ("auth"),
    },
    {
      id: "t-inflected-conc",
      path: "src/MutexGuard.ts",
      body: "nit: lockfile updated concurrently and atomically without idempotence or reentrance",
      domain: /** @type {const} */ ("concurrency"),
    },
    {
      id: "t-cwe-only",
      path: "src/view.ts",
      body: "nit: CWE-79 finding",
      domain: /** @type {const} */ ("security"),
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

  /** @type {readonly [string, "security" | "privacy" | "auth" | "migration" | "concurrency"][]} */
  const tokenChecks = [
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
  ];
  for (const [text, expectedDomain] of tokenChecks) {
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
