import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildUnblockPrompt,
  DEFAULT_UNBLOCK_MAX_ROUNDS,
  evaluateUnblockEligibility,
  formatUnblockRoundMarker,
  parseUnblockRoundMarkers,
  validateUnblockPatch,
} from "./unblock.ts";
import {
  extractCiLogFailureExcerpt,
  formatCheckAnnotationsExcerpt,
  MAX_CHECK_EXCERPT_CHARS,
  resolveCheckRunJobId,
  validateResolvedThreads,
} from "./unblock-helpers.ts";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
const HEAD_D = "d".repeat(40);

function makeEligibleInput(overrides = {}) {
  return {
    unblockEnabled: true,
    headSha: HEAD_A,
    prState: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    headRepoFullName: "example-org/demo",
    baseRepoFullName: "example-org/demo",
    labels: ["bug"],
    labelsTruncated: false,
    ciStatusFailed: true,
    pipelineOutcome: "pass",
    unresolvedThreadCount: 0,
    comments: [],
    ...overrides,
  };
}

test("formatUnblockRoundMarker and parseUnblockRoundMarkers round-trip strictly", () => {
  const m1 = formatUnblockRoundMarker({ round: 1, headSha: HEAD_A });
  const m2 = formatUnblockRoundMarker({
    round: 2,
    headSha: HEAD_B.toUpperCase(),
  });
  assert.equal(m1, `<!-- factory-unblock-round: 1 head=${HEAD_A} -->`);
  assert.equal(m2, `<!-- factory-unblock-round: 2 head=${HEAD_B} -->`);

  const parsed = parseUnblockRoundMarkers([
    { body: `Attempt summary\n${m1}` },
    { body: "Unrelated reviewer comment" },
    { body: `Second attempt\n${m2}` },
  ]);
  assert.equal(parsed.totalRounds, 2);
  assert.equal(parsed.highestRound, 2);
  assert.deepEqual(parsed.attemptedHeads, [HEAD_A, HEAD_B]);
  assert.equal(parsed.lastHeadSha, HEAD_B);

  const filtered = parseUnblockRoundMarkers([
    { body: m1, user: { login: "github-actions[bot]", type: "Bot" } },
    { body: m2, user: { login: "spoof-user", type: "User" } },
    {
      body: formatUnblockRoundMarker({ round: 9, headSha: HEAD_C }),
      user: { login: "github-actions[bot]", type: "User" },
    },
    {
      body: formatUnblockRoundMarker({ round: 2, headSha: HEAD_D }),
      authorLogin: "melodic-automation-lanes[bot]",
      authorType: "Bot",
    },
  ]);
  assert.equal(filtered.totalRounds, 2);
  assert.equal(filtered.highestRound, 2);
  assert.deepEqual(filtered.attemptedHeads, [HEAD_A, HEAD_D]);
});

test("evaluateUnblockEligibility admits first actionable failure round", () => {
  const result = evaluateUnblockEligibility(makeEligibleInput());
  assert.equal(result.status, "eligible");
  assert.equal(result.eligible, true);
  assert.equal(result.shouldEscalate, false);
  assert.equal(result.nextRound, 1);
  assert.equal(result.maxRounds, DEFAULT_UNBLOCK_MAX_ROUNDS);
  assert.equal(
    result.marker,
    `<!-- factory-unblock-round: 1 head=${HEAD_A} -->`,
  );
});

test("evaluateUnblockEligibility admits pipeline fail/hold or unresolved review threads even when CI passed", () => {
  const hold = evaluateUnblockEligibility(
    makeEligibleInput({ ciStatusFailed: false, pipelineOutcome: "hold" }),
  );
  assert.equal(hold.status, "eligible");
  assert.equal(hold.eligible, true);

  const threads = evaluateUnblockEligibility(
    makeEligibleInput({
      ciStatusFailed: false,
      pipelineOutcome: "pass",
      unresolvedThreadCount: 2,
    }),
  );
  assert.equal(threads.status, "eligible");
  assert.equal(threads.eligible, true);

  const quiet = evaluateUnblockEligibility(
    makeEligibleInput({
      ciStatusFailed: false,
      pipelineOutcome: "pass",
      unresolvedThreadCount: 0,
    }),
  );
  assert.equal(quiet.status, "skipped");
  assert.equal(quiet.eligible, false);
});

test("evaluateUnblockEligibility skips disabled, non-OPEN, draft, fork, truncated labels, and hold labels", () => {
  assert.equal(
    evaluateUnblockEligibility(makeEligibleInput({ unblockEnabled: false }))
      .status,
    "skipped",
  );
  assert.equal(
    evaluateUnblockEligibility(makeEligibleInput({ prState: "MERGED" })).status,
    "skipped",
  );
  assert.equal(
    evaluateUnblockEligibility(makeEligibleInput({ isDraft: true })).status,
    "skipped",
  );
  assert.equal(
    evaluateUnblockEligibility(makeEligibleInput({ isCrossRepository: true }))
      .status,
    "skipped",
  );
  assert.equal(
    evaluateUnblockEligibility(
      makeEligibleInput({ headRepoFullName: "fork-user/demo" }),
    ).status,
    "skipped",
  );
  assert.equal(
    evaluateUnblockEligibility(makeEligibleInput({ labelsTruncated: true }))
      .status,
    "skipped",
  );

  for (const label of [
    "needs-human",
    "needs-owner-decision",
    "security: outside-actor",
    "do-not-merge",
    "wip",
    "NEEDS-HUMAN",
  ]) {
    const held = evaluateUnblockEligibility(
      makeEligibleInput({ labels: [label] }),
    );
    assert.equal(held.status, "skipped");
    assert.equal(held.eligible, false);
    assert.ok(held.matchedHoldLabels.length === 1);
  }
});

test("evaluateUnblockEligibility never runs same head SHA twice and escalates after maxRounds", () => {
  const m1 = formatUnblockRoundMarker({ round: 1, headSha: HEAD_A });
  const sameHead = evaluateUnblockEligibility(
    makeEligibleInput({
      headSha: HEAD_A,
      comments: [m1],
    }),
  );
  assert.equal(sameHead.status, "already-attempted-head");
  assert.equal(sameHead.eligible, false);
  assert.equal(sameHead.shouldEscalate, false);

  const m2 = formatUnblockRoundMarker({ round: 2, headSha: HEAD_B });
  const m3 = formatUnblockRoundMarker({ round: 3, headSha: HEAD_C });
  const maxed = evaluateUnblockEligibility(
    makeEligibleInput({
      headSha: HEAD_D,
      maxRounds: 3,
      comments: [m1, m2, m3],
    }),
  );
  assert.equal(maxed.status, "escalate-max-rounds");
  assert.equal(maxed.eligible, false);
  assert.equal(maxed.shouldEscalate, true);
  assert.equal(maxed.priorRounds, 3);
});

test("buildUnblockPrompt stays strictly under 3 KB and names failing checks, findings, and threads", () => {
  const hugeExcerpt = "x".repeat(5000);
  const prompt = buildUnblockPrompt({
    prNumber: 42,
    headSha: HEAD_A,
    baseRef: "main",
    headRef: "feat/demo",
    round: 1,
    maxRounds: 3,
    failingChecks: [
      {
        name: "Test Bash (0)",
        conclusion: "failure",
        excerpt: hugeExcerpt,
      },
    ],
    reviewFindings: [
      {
        severity: "error",
        path: "src/app.mjs",
        line: 12,
        message: "Missing null check",
      },
    ],
    unresolvedThreads: [
      {
        authorLogin: "claude[bot]",
        path: "src/app.mjs",
        line: 14,
        body: "Handle empty array input cleanly",
      },
    ],
  });

  const bytes = Buffer.byteLength(prompt, "utf8");
  assert.ok(bytes > 0 && bytes < 3072, `expected <3KB prompt, got ${bytes}`);
  assert.match(prompt, /PR #42/u);
  assert.match(prompt, /Test Bash \(0\)/u);
  assert.match(prompt, /Missing null check/u);
  assert.match(prompt, /Handle empty array input cleanly/u);
  assert.match(prompt, /Do not weaken tests or security checks/u);
});

test("validateUnblockPatch rejects renames from restricted paths using git diff --cached --no-renames", () => {
  const dir = mkdtempSync(join(tmpdir(), "unblock-patch-test-"));
  try {
    /** @param {...string} args */
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        { cwd: dir, encoding: "utf8" },
      );
    git("init", "-q");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    mkdirSync(join(dir, ".githooks"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, ".githooks/pre-commit"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(dir, "scripts/ok.sh"), "#!/bin/sh\nexit 0\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");

    git("mv", ".githooks/pre-commit", "scripts/pre-commit");
    const renamePatch = git("diff", "--cached", "-M");
    git("reset", "--hard", "HEAD");

    const patchFile = join(dir, "rename.patch");
    writeFileSync(patchFile, renamePatch);
    git("apply", patchFile);
    rmSync(patchFile);
    git("add", "-A");

    const stagedPaths = git(
      "diff",
      "--cached",
      "--name-only",
      "-z",
      "--no-renames",
    )
      .split("\0")
      .filter(Boolean);
    const summary = git("diff", "--cached", "--summary", "--no-renames");
    const verdict = validateUnblockPatch({ stagedPaths, summary });
    assert.equal(verdict.allowed, false);
    assert.deepEqual(verdict.blockedPaths, [".githooks/pre-commit"]);
    assert.match(verdict.reason, /\.githooks\/pre-commit/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateUnblockPatch rejects symlinks and restricted files while allowing normal code", () => {
  assert.equal(
    validateUnblockPatch({ stagedPaths: ["src/app.mjs", "src/app.test.mjs"] })
      .allowed,
    true,
  );
  assert.equal(
    validateUnblockPatch({
      stagedPaths: ["src/link"],
      summary: " create mode 120000 src/link\n",
    }).allowed,
    false,
  );
  assert.equal(
    validateUnblockPatch({ stagedPaths: [".factory.json"] }).allowed,
    false,
  );
});

test("resolveCheckRunJobId, formatCheckAnnotationsExcerpt, and extractCiLogFailureExcerpt extract high-signal CI failures", () => {
  assert.equal(
    resolveCheckRunJobId({
      id: 123,
      details_url:
        "https://github.com/example/repo/actions/runs/999/job/555444333",
    }),
    555444333,
  );
  assert.equal(resolveCheckRunJobId({ id: 777 }), 777);
  assert.equal(resolveCheckRunJobId({ id: "bad", details_url: "" }), null);

  const ann = formatCheckAnnotationsExcerpt([
    {
      path: "scripts/lint.sh",
      start_line: 14,
      annotation_level: "failure",
      title: "ShellCheck",
      message: "Double quote to prevent globbing",
    },
  ]);
  assert.equal(
    ann,
    "scripts/lint.sh:14 [failure] ShellCheck: Double quote to prevent globbing",
  );

  const rawLog = [
    "2026-12-05T10:00:00.123456Z Run check skills",
    "2026-12-05T10:00:01.000000Z \u001b[31m##[error]Process completed with exit code 1.\u001b[0m",
    "2026-12-05T10:00:02.000000Z ::error file=a.md::broken link",
    "2026-12-05T10:00:03.000000Z ABOVE 400 lines in src/big.ts",
    "2026-12-05T10:00:04.000000Z VIOLATION: missing trailing newline",
    "2026-12-05T10:00:05.000000Z FAIL test/app.test.mjs",
    "2026-12-05T10:00:06.000000Z Error: expected true to equal false",
    "2026-12-05T10:00:07.000000Z harmless trailing info",
  ].join("\n");
  const excerpt = extractCiLogFailureExcerpt(rawLog);
  assert.match(excerpt, /##\[error\]Process completed with exit code 1\./u);
  assert.match(excerpt, /::error file=a\.md::broken link/u);
  assert.match(excerpt, /ABOVE 400 lines/u);
  assert.match(excerpt, /VIOLATION: missing trailing newline/u);
  assert.match(excerpt, /FAIL test\/app\.test\.mjs/u);
  assert.match(excerpt, /Error: expected true to equal false/u);
  assert.doesNotMatch(excerpt, /harmless trailing info/u);
  assert.equal(excerpt.includes("\u001b["), false);

  const longLog = Array.from(
    { length: 200 },
    (_, i) => `Error: failure number ${i} ${"x".repeat(40)}`,
  ).join("\n");
  const capped = extractCiLogFailureExcerpt(longLog);
  assert.ok(capped.length <= MAX_CHECK_EXCERPT_CHARS);
  assert.ok(capped.endsWith("..."));

  const noSignal = "line 1\nline 2\nfinal cause\n";
  assert.match(extractCiLogFailureExcerpt(noSignal), /final cause/u);
});

test("validateResolvedThreads enforces fail-closed allowlist, reply sanitization, and unblock-fix schema contract", () => {
  const res = validateResolvedThreads(
    [
      {
        id: "PRRT_valid_1",
        reply: "Fixed in src/app.ts \u2014 verified by @reviewer\nnext line",
      },
      { id: "PRRT_forged_999", reply: "Attempted forged resolution" },
      { id: "PRRT_valid_1", reply: "Duplicate ID" },
      { id: "PRRT_valid_2", reply: "   " },
      { id: "PRRT_valid_3", reply: "a".repeat(500) },
    ],
    ["PRRT_valid_1", "PRRT_valid_2", "PRRT_valid_3"],
  );
  assert.equal(res.accepted.length, 2);
  assert.equal(res.accepted[0]?.id, "PRRT_valid_1");
  assert.doesNotMatch(res.accepted[0]?.reply ?? "", /\u2014/u);
  assert.doesNotMatch(res.accepted[0]?.reply ?? "", /@reviewer\b/u);
  assert.doesNotMatch(res.accepted[0]?.reply ?? "", /\n/u);
  assert.equal(res.accepted[1]?.id, "PRRT_valid_3");
  assert.equal(res.accepted[1]?.reply.length, 400);
  assert.deepEqual(
    res.rejected.map((r) => [r.id, r.reason]),
    [
      ["PRRT_forged_999", "untrusted-thread-id"],
      ["PRRT_valid_1", "duplicate-thread-id"],
      ["PRRT_valid_2", "empty-reply"],
    ],
  );

  const schema = JSON.parse(
    readFileSync(join(import.meta.dirname, "unblock-fix.schema.json"), "utf8"),
  );
  assert.equal(schema.required.includes("resolved_threads"), false);
  assert.equal(schema.properties.resolved_threads.maxItems, 25);
  assert.deepEqual(schema.properties.resolved_threads.default, []);
  assert.equal(
    schema.properties.resolved_threads.items.properties.reply.maxLength,
    400,
  );
});
