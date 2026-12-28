import assert from "node:assert/strict";
import test from "node:test";

import {
  type CodexCommentInput,
  evaluateCodexFallbackForStage,
  evaluateCodexFallbackWaitStep,
} from "../src/capabilities/pull-request-review/index.ts";
import { CODEX_BOT_USER_ID, CODEX_BOT_USER_LOGIN } from "../src/shared/code-hosting/index.ts";
import { findingsCountOf, HEAD_SHA as HEAD, reduceReviewLane } from "./reduce-lane.ts";

const OTHER = "b".repeat(40);
const CODEX = { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN };
const SUMMARY = "<!-- codex-pull-request-review-summary -->";
const RECEIPT = "<!-- codex-review-receipt:v1 -->";

const review = (any: boolean | null, open = any, more = {}) => ({
  commit_sha: HEAD,
  status: "completed",
  has_any_findings: any,
  has_unresolved_findings: open,
  ...more,
});
const CLEAN = review(false);
const OPEN = review(true);
const UNKNOWN = review(null);
const RUNNING = review(null, null, { status: "running" });

const marker = (code: object, security = code) =>
  `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: code, security_review: security })} -->`;
const summary = (value: object, rest = "") => `${SUMMARY}\n${marker(value)}\n${rest}`;
const note = (value: object) => `A finding that quotes ${marker(value)}`;
const receipt = (sha = HEAD) =>
  `${RECEIPT}\n\n### \u{1F6E1}\uFE0F Codex Security Review\n\nSecurity review completed. No security issues were found in this pull request.\n\n**Reviewed commit:** \`${sha.slice(0, 10)}\``;

const posted = (bodies: readonly string[], user: object = CODEX) =>
  bodies.map((body, index) => ({
    id: index + 1,
    user,
    body,
    updated_at: `2026-12-15T00:00:0${index}Z`,
  }));

const LANES = ["code-review", "security-review"] as const;
const LEGS = [{ leg: "primary", result: "failure", failureClass: "rate-limit" }];
const TRUSTED = { expectedBotUserId: CODEX.id, expectedBotLogin: CODEX.login };

function read(lane: (typeof LANES)[number], comments: readonly CodexCommentInput[]) {
  const decision = evaluateCodexFallbackForStage({
    ...TRUSTED,
    lane,
    headSha: HEAD,
    comments,
    legOutcomes: LEGS,
    missingPartitionIds: ["p01"],
    totalPartitionCount: 1,
  });
  if (decision.satisfied) return "clean";
  return decision.hasUnresolvedFindings ? "open" : "unknown";
}

function reduce(
  lane: (typeof LANES)[number],
  comments: readonly CodexCommentInput[],
  isSameRepo = true,
) {
  return reduceReviewLane(lane, LEGS, {
    isSameRepo,
    codexFallback: { ...TRUSTED, comments },
  });
}

const CASES: readonly [string, readonly string[], "clean" | "unknown" | "open"][] = [
  ["a clean summary", [summary(CLEAN)], "clean"],
  ["an open summary", [summary(OPEN)], "open"],
  ["a summary with resolved findings", [summary(review(true, false))], "clean"],
  ["an unfinished summary", [summary(RUNNING)], "unknown"],
  ["only a clean note", [note(CLEAN)], "unknown"],
  ["only an open note", [note(OPEN)], "open"],
  ["a clean note after an open note", [note(OPEN), note(CLEAN)], "open"],
  ["a clean note after a clean summary", [summary(CLEAN), note(CLEAN)], "clean"],
  ["an open note after a clean summary", [summary(CLEAN), note(OPEN)], "open"],
  ["a clean note after an open summary", [summary(OPEN), note(CLEAN)], "open"],
  ["a clean note after an unfinished summary", [summary(RUNNING), note(CLEAN)], "unknown"],
  ["an open note between two clean states", [summary(CLEAN), note(OPEN), note(CLEAN)], "open"],
  ["a clean summary after an open note", [note(OPEN), summary(CLEAN)], "clean"],
  ["an open summary after a clean one", [summary(CLEAN), summary(OPEN)], "open"],
  ["a second, clean summary after an open one", [summary(OPEN), summary(CLEAN)], "open"],
  ["a clean summary that quotes an open state", [summary(CLEAN, note(OPEN))], "open"],
  ["an open summary that quotes a clean state", [summary(OPEN, note(CLEAN))], "open"],
  [
    "a malformed note after a clean summary",
    [summary(CLEAN), "<!-- codex-review-state:v1 { -->"],
    "unknown",
  ],
  [
    "a malformed note after an open summary",
    [summary(OPEN), "<!-- codex-review-state:v1 { -->"],
    "open",
  ],
  ["a quoted summary", [`> ${summary(CLEAN)}`], "unknown"],
  ["a summary without a state", [`${SUMMARY}\n${note(CLEAN)}`], "unknown"],
  [
    "a summary whose state is cut off",
    [`${SUMMARY}\n<!-- codex-review-state:v1 {"code_review":null`],
    "unknown",
  ],
  [
    "a clean note after a summary whose state is cut off",
    [`${SUMMARY}\n<!-- codex-review-state:v1 {"code_review":null`, note(CLEAN)],
    "unknown",
  ],
  [
    "a summary of another commit",
    [summary(review(false, false, { commit_sha: OTHER }))],
    "unknown",
  ],
];

for (const lane of LANES) {
  test(`${lane} reads a clean Codex review from its summary comment`, () => {
    for (const [name, bodies, verdict] of CASES) {
      assert.equal(read(lane, posted(bodies)), verdict, name);
    }
  });

  test(`${lane} counts no findings only when every Codex state agrees`, () => {
    const resolved = review(true, false);
    const count = (...bodies: string[]) => findingsCountOf(lane, reduce(lane, posted(bodies)));
    assert.equal(count(summary(CLEAN), note(CLEAN)), 0);
    assert.equal(count(summary(resolved), note(CLEAN)), null);
    assert.equal(count(summary(CLEAN), note(resolved)), null);
  });

  test(`${lane} ignores a Codex state from another account`, () => {
    const comments = [
      ...posted([summary(CLEAN)]),
      ...posted([note(OPEN)], { id: 1, login: "someone" }),
    ];
    assert.equal(read(lane, comments), "clean");
  });
}

test("the order of Codex's comments is the order of their last change", () => {
  const [first, second] = posted([summary(CLEAN), note(OPEN)]);
  assert.ok(first && second);
  for (const lane of LANES) {
    assert.equal(read(lane, [first, second]), "open");
    assert.equal(read(lane, [second, first]), "open");
    const edited: CodexCommentInput = {
      ...first,
      updated_at: "2026-12-15T00:01:00Z",
    };
    assert.equal(read(lane, [edited, second]), "clean");
  }
});

test("a security receipt counts only in its own comment and for this commit", () => {
  const cases: readonly [string, string, string][] = [
    ["its own comment", receipt(), "clean"],
    ["another commit", receipt(OTHER), "unknown"],
    ["another letter case", receipt().toLowerCase(), "unknown"],
    [
      "a receipt with findings",
      receipt().replace("No security issues", `2 issues. ${receipt()}`),
      "unknown",
    ],
    ["a quote", `> ${receipt()}`, "unknown"],
    ["a code review receipt", `${RECEIPT}\n\nCodex Review: ${receipt()}`, "unknown"],
  ];
  for (const [name, body, verdict] of cases) {
    const comments = posted([summary(UNKNOWN), body]);
    assert.equal(read("security-review", comments), verdict, name);
    assert.equal(read("code-review", comments), "unknown", name);
  }
});

test("an open or unknown Codex review decides the verdict, on a fork too", () => {
  const verdicts = (body: string) =>
    [true, false].map(
      (isSameRepo) => reduce("code-review", posted([body]), isSameRepo).codeVerdict,
    );
  assert.deepEqual(verdicts(summary(CLEAN)), ["pass", "pass"]);
  assert.deepEqual(verdicts(note(CLEAN)), ["skip", "fail"]);
  assert.deepEqual(verdicts(note(OPEN)), ["fail", "fail"]);
});

test("waiting for Codex follows its newest state", () => {
  const cases: readonly [readonly string[], string][] = [
    [[], "request-codex-security-review"],
    [[summary(RUNNING)], "awaiting-codex-review"],
    [[summary(CLEAN)], "codex-stages-completed"],
    [[summary(CLEAN), note(RUNNING)], "awaiting-codex-review"],
    [[summary(RUNNING), note(OPEN)], "codex-stages-completed"],
  ];
  for (const [bodies, reason] of cases) {
    const decision = evaluateCodexFallbackWaitStep({
      headSha: HEAD,
      comments: posted(bodies),
      needCodeReview: true,
      needSecurityReview: true,
      elapsedMs: 0,
    });
    assert.equal(decision.reason, reason, bodies.join("\n"));
  }
});

const PRIMARY = {
  p01: {
    leg: "primary",
    data: {
      head_sha: HEAD,
      partition_id: "p01",
      coverage_mode: "full",
      verdict: "pass",
      findings: [],
    },
  },
};

function alongsidePrimary(
  bodies: readonly string[],
  overrides: Parameters<typeof reduceReviewLane>[2] = {},
) {
  return reduceReviewLane("code-review", [{ leg: "primary", result: "success" }], {
    runSecurityReview: true,
    codeVerdictsByPartition: PRIMARY,
    securityVerdictsByPartition: PRIMARY,
    codexFallback: { ...TRUSTED, comments: posted(bodies) },
    ...overrides,
  });
}

test("the trusted HEAD receipt reports open lanes without changing any gate inputs or outcomes", () => {
  const mixed = `${SUMMARY}\n${marker(OPEN, CLEAN)}`;
  const { codexAdvisory, ...verdict } = alongsidePrimary([mixed]);
  assert.deepEqual(codexAdvisory, { code: "unresolved", security: "clean" });
  assert.equal(verdict.pipelineOutcome, "pass");
  assert.deepEqual(verdict, alongsidePrimary([]));
  assert.deepEqual(alongsidePrimary([summary(OPEN)]).codexAdvisory, {
    code: "unresolved",
    security: "unresolved",
  });
});

test("a newer trusted HEAD note can contradict a clean Codex advisory", () => {
  const bodies = [summary(CLEAN), note(OPEN)];
  const { codexAdvisory, ...verdict } = alongsidePrimary(bodies);
  assert.deepEqual(codexAdvisory, { code: "unresolved", security: "unresolved" });
  assert.deepEqual(verdict, alongsidePrimary([]));
  assert.deepEqual(alongsidePrimary([...bodies, note(CLEAN)]).codexAdvisory, codexAdvisory);
  assert.deepEqual(alongsidePrimary([summary(OPEN), summary(CLEAN)]).codexAdvisory, codexAdvisory);
  const clean = alongsidePrimary([summary(CLEAN)]);
  assert.deepEqual(alongsidePrimary([note(OPEN), summary(CLEAN)]), clean);
  assert.deepEqual(alongsidePrimary([summary(CLEAN, note(OPEN))]), clean);
  assert.deepEqual(alongsidePrimary([summary(CLEAN), note({ ...OPEN, commit_sha: OTHER })]), clean);
  const comments = posted(bodies).reverse();
  assert.deepEqual(
    alongsidePrimary([], { codexFallback: { ...TRUSTED, comments } }).codexAdvisory,
    codexAdvisory,
  );
  const untrusted = posted(bodies).map((entry, index) =>
    index === 0 ? entry : { ...entry, user: { ...CODEX, id: 1 } },
  );
  assert.deepEqual(
    alongsidePrimary([], { codexFallback: { ...TRUSTED, comments: untrusted } }),
    clean,
  );
});

test("a newer note can contradict a HEAD summary recorded after a base change", () => {
  const row =
    '| 📝 **Code Review** | ✅ **Completed** <relative-time datetime="2026-12-15T00:00:00Z">';
  const advisory = (...bodies: string[]) =>
    alongsidePrimary([], {
      codexFallback: {
        ...TRUSTED,
        comments: posted(bodies),
        baseChangedAt: "2026-12-14T23:59:59Z",
      },
    }).codexAdvisory;
  assert.deepEqual(advisory(summary(CLEAN, row)), { code: "clean" });
  assert.deepEqual(advisory(summary(CLEAN, row), note(OPEN)), { code: "unresolved" });
  assert.equal(advisory(summary(CLEAN), note(OPEN)), undefined);
});

test("a running Codex review suppresses the older clean advisory only for its lane", () => {
  assert.deepEqual(alongsidePrimary([summary(CLEAN), summary(RUNNING)]), alongsidePrimary([]));
  assert.deepEqual(alongsidePrimary([summary(CLEAN), note(RUNNING)]), alongsidePrimary([]));
  const mixed = `${SUMMARY}\n${marker(RUNNING, CLEAN)}`;
  assert.deepEqual(alongsidePrimary([summary(CLEAN), mixed]).codexAdvisory, { security: "clean" });
  assert.deepEqual(alongsidePrimary([summary(RUNNING), summary(CLEAN)]).codexAdvisory, {
    code: "clean",
    security: "clean",
  });
});

test("a clean Codex advisory cannot release a primary failure or hold", () => {
  for (const verdict of ["changes-requested", "escalate"]) {
    const codeVerdictsByPartition = { p01: { data: { ...PRIMARY.p01.data, verdict } } };
    const { codexAdvisory, ...result } = alongsidePrimary([summary(CLEAN)], {
      codeVerdictsByPartition,
    });
    assert.deepEqual(codexAdvisory, { code: "clean", security: "clean" });
    assert.deepEqual(result, alongsidePrimary([], { codeVerdictsByPartition }));
    assert.equal(result.shouldSetFailed, true);
  }
});

test("Codex advisory omits unavailable, untrusted, unbound and disabled evidence", () => {
  const baseline = alongsidePrimary([]);
  assert.equal(Object.hasOwn(baseline, "codexAdvisory"), false);
  for (const body of [
    note(CLEAN),
    note(OPEN),
    summary(RUNNING),
    summary(UNKNOWN),
    summary(review(false, false, { commit_sha: OTHER })),
    summary(review(true, true, { status: "rate-limited" })),
    `${SUMMARY}\n<!-- codex-review-state:v1 { -->`,
  ]) {
    assert.deepEqual(alongsidePrimary([body]), baseline, body);
  }
  for (const user of [
    { ...CODEX, type: "User" },
    { ...CODEX, id: 1 },
    { ...CODEX, login: "other" },
  ]) {
    assert.deepEqual(
      alongsidePrimary([], {
        codexFallback: { ...TRUSTED, comments: posted([summary(OPEN)], user) },
      }),
      baseline,
    );
  }
  const comments = posted([summary(CLEAN)]);
  for (const baseChangedAt of [null, "2026-12-15T00:00:01Z"]) {
    assert.deepEqual(
      alongsidePrimary([], { codexFallback: { ...TRUSTED, comments, baseChangedAt } }),
      baseline,
    );
  }
  assert.deepEqual(alongsidePrimary([summary(OPEN)], { codexAdvisoryEnabled: false }), baseline);
  assert.deepEqual(
    alongsidePrimary([summary(OPEN)], { degradation: { codexProviderDisabled: true } }),
    baseline,
  );
  assert.deepEqual(alongsidePrimary([summary(UNKNOWN), receipt()]).codexAdvisory, {
    security: "clean",
  });
});

test("a lane using Codex fallback never treats its deciding receipt as advisory", () => {
  for (const failureClass of ["rate-limit", "credit-stop", "disabled"]) {
    const disabled = failureClass === "disabled";
    const legs = disabled ? [] : [{ leg: "primary", result: "failure", failureClass }];
    for (const state of [CLEAN, OPEN]) {
      const codexFallback = {
        ...TRUSTED,
        codeClaudeDisabled: disabled,
        comments: posted([summary(state)]),
      };
      const result = reduceReviewLane("code-review", legs, { codexFallback });
      assert.equal(result.pipelineOutcome, state === CLEAN ? "pass" : "fail");
      assert.equal(result.codexAdvisory, undefined);
      assert.deepEqual(
        result,
        reduceReviewLane("code-review", legs, { codexFallback, codexAdvisoryEnabled: false }),
      );
      const mixed = reduceReviewLane("code-review", legs, {
        codexFallback,
        runSecurityReview: true,
        securityVerdictsByPartition: PRIMARY,
      });
      assert.equal(mixed.pipelineOutcome, result.pipelineOutcome);
      assert.deepEqual(mixed.codexAdvisory, { security: state === CLEAN ? "clean" : "unresolved" });
    }
  }
});

test("advisory-only evidence cannot satisfy a missing primary leg", () => {
  const codexFallback = { ...TRUSTED, comments: [] };
  const missing = reduceReviewLane("code-review", LEGS, { codexFallback });
  for (const state of [CLEAN, OPEN]) {
    const codexAdvisoryReceipt = { ...TRUSTED, comments: posted([summary(state)]) };
    assert.deepEqual(
      reduceReviewLane("code-review", LEGS, { codexFallback, codexAdvisoryReceipt }),
      missing,
    );
  }
});
