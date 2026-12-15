import assert from "node:assert/strict";
import test from "node:test";
import {
  type CodexCommentInput,
  evaluateCodexFallbackForStage,
  evaluateCodexFallbackWaitStep,
  reducePrPipelineVerdicts,
} from "../src/capabilities/pull-request-review/index.ts";
import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
} from "../src/shared/kernel/index.ts";

const HEAD = "a".repeat(40);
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

const marker = (code: object, security: object) =>
  `<!-- codex-review-state:v1 ${JSON.stringify({ code_review: code, security_review: security })} -->`;
const summary = (code: object, security = code, rest = "") =>
  `${SUMMARY}\n${marker(code, security)}\n${rest}`;
const note = (code: object, security = code) =>
  `A finding that quotes ${marker(code, security)}`;
const receipt = (sha = HEAD) =>
  `${RECEIPT}\n\n### 🛡️ Codex Security Review\n\nSecurity review completed. No security issues were found in this pull request.\n\n**Reviewed commit:** \`${sha.slice(0, 10)}\``;

/** Comments in the order in which Codex last changed them. */
const posted = (bodies: readonly string[], user: object = CODEX) =>
  bodies.map((body, index) => ({
    id: index + 1,
    user,
    body,
    updated_at: `2026-12-15T00:00:0${index}Z`,
  }));

const LANES = ["code-review", "security-review"] as const;
const LEGS = [
  { leg: "primary", result: "failure", failureClass: "rate-limit" },
];
const TRUSTED = { expectedBotUserId: CODEX.id, expectedBotLogin: CODEX.login };

/** What Codex's comments say about the lane, when its own agents stopped at a limit. */
function read(
  lane: (typeof LANES)[number],
  comments: readonly CodexCommentInput[],
) {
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
  const isCode = lane === "code-review";
  return reducePrPipelineVerdicts({
    headSha: HEAD,
    ctxResult: "success",
    stage: lane,
    runCodeReview: isCode,
    runSecurityReview: !isCode,
    runSpecVerify: false,
    specEnabled: false,
    specSkip: true,
    partitions: [{ id: "01", partitionId: "p01" }],
    expectedCoverageMode: "full",
    isSameRepo,
    codexFallback: {
      ...TRUSTED,
      comments,
      ...(isCode ? { codeLegOutcomes: LEGS } : { securityLegOutcomes: LEGS }),
    },
  });
}

const CASES: readonly [
  string,
  readonly string[],
  "clean" | "unknown" | "open",
][] = [
  ["a clean summary", [summary(CLEAN)], "clean"],
  ["an open summary", [summary(OPEN)], "open"],
  ["a summary with resolved findings", [summary(review(true, false))], "clean"],
  ["an unfinished summary", [summary(RUNNING)], "unknown"],
  ["only a clean note", [note(CLEAN)], "unknown"],
  ["only an open note", [note(OPEN)], "open"],
  ["a clean note after an open note", [note(OPEN), note(CLEAN)], "open"],
  [
    "a clean note after a clean summary",
    [summary(CLEAN), note(CLEAN)],
    "clean",
  ],
  ["an open note after a clean summary", [summary(CLEAN), note(OPEN)], "open"],
  ["a clean note after an open summary", [summary(OPEN), note(CLEAN)], "open"],
  [
    "a clean note after an unfinished summary",
    [summary(RUNNING), note(CLEAN)],
    "unknown",
  ],
  [
    "an open note between two clean states",
    [summary(CLEAN), note(OPEN), note(CLEAN)],
    "open",
  ],
  ["a clean summary after an open note", [note(OPEN), summary(CLEAN)], "clean"],
  [
    "an open summary after a clean one",
    [summary(CLEAN), summary(OPEN)],
    "open",
  ],
  [
    "a second, clean summary after an open one",
    [summary(OPEN), summary(CLEAN)],
    "open",
  ],
  [
    "a clean summary that quotes an open state",
    [summary(CLEAN, CLEAN, note(OPEN))],
    "open",
  ],
  [
    "an open summary that quotes a clean state",
    [summary(OPEN, OPEN, note(CLEAN))],
    "open",
  ],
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
    const count = (...bodies: string[]) => {
      const result = reduce(lane, posted(bodies));
      return lane === "code-review"
        ? result.codeFindingsCount
        : result.securityFindingsCount;
    };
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
    [
      "a receipt with findings",
      receipt().replace("No security issues", `2 issues. ${receipt()}`),
      "unknown",
    ],
    ["a quote", `> ${receipt()}`, "unknown"],
    [
      "a code review receipt",
      `${RECEIPT}\n\nCodex Review: ${receipt()}`,
      "unknown",
    ],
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
      (isSameRepo) =>
        reduce("code-review", posted([body]), isSameRepo).codeVerdict,
    );
  assert.deepEqual(verdicts(summary(CLEAN)), ["pass", "pass"]);
  assert.deepEqual(verdicts(note(CLEAN)), ["skip", "fail"]);
  assert.deepEqual(verdicts(note(OPEN)), ["fail", "fail"]);
});

test("waiting for Codex ends at a complete review, and at a clean one only with its summary", () => {
  const request = "request-codex-security-review";
  const waits = "awaiting-codex-review";
  const done = "codex-stages-completed";
  const cases: readonly [readonly string[], string][] = [
    [[summary(CLEAN)], done],
    [[summary(CLEAN), note(CLEAN)], done],
    [[summary(OPEN)], done],
    [[note(OPEN)], done],
    [[summary(RUNNING), note(OPEN)], done],
    [[summary(RUNNING), note(OPEN, CLEAN)], done],
    [[summary(RUNNING), note(UNKNOWN)], done],
    [[note(CLEAN)], request],
    [[note(OPEN), note(CLEAN)], request],
    [[summary(RUNNING), note(CLEAN)], waits],
    [[summary(CLEAN, RUNNING), note(CLEAN)], waits],
    [[summary(CLEAN), note(RUNNING)], waits],
  ];
  const reasonFor = (bodies: readonly string[], code: boolean, sec: boolean) =>
    evaluateCodexFallbackWaitStep({
      headSha: HEAD,
      comments: posted(bodies),
      needCodeReview: code,
      needSecurityReview: sec,
      elapsedMs: 0,
    }).reason;
  for (const [bodies, reason] of cases) {
    assert.equal(reasonFor(bodies, true, true), reason, bodies.join("\n"));
  }
  const oneRunning = [summary(CLEAN, RUNNING)];
  assert.equal(reasonFor(oneRunning, true, false), done);
  assert.equal(reasonFor(oneRunning, false, true), waits);
  const oneRunningBelow = [...oneRunning, note(CLEAN)];
  assert.equal(reasonFor(oneRunningBelow, true, false), done);
  assert.equal(reasonFor(oneRunningBelow, false, true), waits);
  const codeNote = [summary(RUNNING), note(CLEAN, RUNNING)];
  assert.equal(reasonFor(codeNote, true, false), waits);
  const securityNote = [summary(RUNNING), note(RUNNING, CLEAN)];
  assert.equal(reasonFor(securityNote, false, true), waits);
});
