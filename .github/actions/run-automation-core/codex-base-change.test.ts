import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { CODEX_BOT_USER_ID, CODEX_BOT_USER_LOGIN } from "#automation-core";
import { handleAwaitCodexFallback } from "./commands/codex-fallback-wait.ts";
import { PR_VERDICT_COMMANDS } from "./commands/pr-verdicts.ts";

const HEAD_SHA = "a".repeat(40);
const at = (minute: number) =>
  `2026-01-01T00:${String(minute).padStart(2, "0")}:00Z`;
const OUR_BOT = { id: 41_898_282, login: "github-actions[bot]", type: "Bot" };
const CODEX = {
  id: CODEX_BOT_USER_ID,
  login: CODEX_BOT_USER_LOGIN,
  type: "Bot",
};
const SECURITY_REQUEST = `@codex security review\n<!-- automation-codex-security-request:${HEAD_SHA} -->`;
const CODE_REQUEST = `@codex review\n<!-- automation-codex-code-request:${HEAD_SHA} -->`;
const REQUESTS = [SECURITY_REQUEST, CODE_REQUEST];
const LIMIT = [
  { leg: "primary", result: "failure", failureClass: "rate-limit" },
];

const reduce = new Map(PR_VERDICT_COMMANDS).get("reduce-pr-verdicts");

type Findings = boolean | null;
const review = (unresolved: Findings, status = "completed") => ({
  commit_sha: HEAD_SHA,
  has_any_findings: unresolved,
  has_unresolved_findings: unresolved,
  status,
});
const comment = (user: typeof CODEX, body: string, minute: number) => ({
  id: minute + 1,
  user,
  body,
  created_at: at(0),
  updated_at: at(minute),
});
const codexSummary = (
  minute: number,
  code: Findings = false,
  security: Findings = code,
) =>
  comment(
    CODEX,
    `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify(
      { code_review: review(code), security_review: review(security) },
    )} -->`,
    minute,
  );
const receipt = (minute: number) =>
  comment(
    CODEX,
    `<!-- codex-review-receipt:v1 -->\n\n### 🛡️ Codex Security Review\n\nSecurity review completed. No security issues were found in this pull request.\n\n**Reviewed commit:** \`${HEAD_SHA}\``,
    minute,
  );
const ourRequests = (minute: number) =>
  REQUESTS.map((body) => comment(OUR_BOT, body, minute));
const changed = (minute: number, event = "base_ref_changed") => ({
  event,
  created_at: at(minute),
});

interface World {
  readonly comments: readonly ReturnType<typeof comment>[];
  readonly events?: readonly (readonly object[])[];
  readonly eventsStatus?: number;
  readonly answer?: ReturnType<typeof comment>;
}

async function runReview(t: TestContext, world: World) {
  const dir = mkdtempSync(path.join(tmpdir(), "codex-base-change-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const payloadFile = path.join(dir, "payload.json");
  writeFileSync(
    payloadFile,
    JSON.stringify({
      repository: "octo/repo",
      prNumber: 1,
      headSha: HEAD_SHA,
      apiBaseUrl: "https://api.example.test",
      needCodeReview: true,
      needSecurityReview: true,
      ctxResult: "success",
      stage: "all",
      runCodeReview: true,
      runSecurityReview: true,
      specSkip: true,
      partitionSummary: {
        coverage_mode: "full",
        partitions: [{ id: "01", partitionId: "p01" }],
      },
      commentsFile: path.join(dir, "comments.json"),
      codeLegOutcomes: LIMIT,
      securityLegOutcomes: LIMIT,
      isSameRepo: true,
      degradation: { isSameRepo: true },
    }),
  );
  const posted: string[] = [];
  const comments = [...world.comments];
  const pages = world.events ?? [[]];
  let clock = 0;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const { body } = JSON.parse(String(init.body)) as { body: string };
      posted.push(body);
      if (posted.length > 4) clock = Number.MAX_SAFE_INTEGER;
      comments.push(comment(OUR_BOT, body, 50));
      if (world.answer && posted.length === 2) comments.push(world.answer);
      return Response.json({}, { status: 201 });
    }
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/comments")) return Response.json(comments);
    assert.equal(pathname, "/repos/octo/repo/issues/1/events");
    const page = Number(searchParams.get("page") ?? 1);
    return Response.json(pages[page - 1] ?? [], {
      status: world.eventsStatus ?? 200,
      headers:
        page < pages.length
          ? {
              link: `<https://api.example.test${pathname}?page=${page + 1}>; rel="next"`,
            }
          : {},
    });
  };
  const ctx = {
    payloadFile,
    token: "unused",
    fetchImpl,
    sleep: async (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    warn: () => undefined,
  } as unknown as Parameters<typeof handleAwaitCodexFallback>[0];
  await handleAwaitCodexFallback(ctx);
  const payload = JSON.parse(readFileSync(payloadFile, "utf8"));
  const reduced = reduce?.(ctx);
  const result = JSON.parse(String(reduced?.outputs?.["result-json"]));
  return {
    posted,
    comments,
    baseChangedAt: payload.codexFallback.baseChangedAt,
    code: result.codeVerdict,
    security: result.securityVerdict,
    reasons: result.degradedReasons as string[],
  };
}
const OLDER = /it may predate the latest base change$/u;

for (const [name, events] of [
  ["without a base change", [[]]],
  ["after an older base change", [[changed(5)]]],
  ["after other events", [[changed(30, "labeled")]]],
] as const) {
  test(`a Codex result counts ${name}`, async (t) => {
    const run = await runReview(t, { comments: [codexSummary(20)], events });
    assert.deepEqual([run.code, run.security], ["pass", "pass"]);
    assert.deepEqual(run.posted, []);
  });
}

for (const event of ["base_ref_changed", "automatic_base_change_succeeded"]) {
  test(`${event}: Codex is asked once more, and an older result doesn't count`, async (t) => {
    const world = {
      comments: [...ourRequests(10), codexSummary(20)],
      events: [[changed(20, event)]],
    };
    const first = await runReview(t, world);
    assert.deepEqual(first.posted, REQUESTS);
    assert.deepEqual([first.code, first.security], ["skip", "skip"]);
    assert.equal(first.reasons.length, 2);
    for (const reason of first.reasons) assert.match(reason, OLDER);

    const rerun = await runReview(t, { ...world, comments: first.comments });
    assert.deepEqual(rerun.posted, []);
    assert.deepEqual([rerun.code, rerun.security], ["skip", "skip"]);
  });
}

test("a new Codex answer after the base change counts", async (t) => {
  const run = await runReview(t, {
    comments: [...ourRequests(10), codexSummary(20)],
    events: [[changed(30)]],
    answer: codexSummary(55),
  });
  assert.deepEqual(run.posted, REQUESTS);
  assert.deepEqual([run.code, run.security], ["pass", "pass"]);
});

test("the latest of several base changes counts, on every page", async (t) => {
  const events = [
    [changed(5), changed(30)],
    [changed(8), changed(1, "labeled")],
  ];
  const run = await runReview(t, { comments: [codexSummary(20)], events });
  assert.equal(run.baseChangedAt, at(30));
  assert.deepEqual([run.code, run.security], ["skip", "skip"]);
  const reversed = await runReview(t, {
    comments: [codexSummary(20)],
    events: [...events].reverse(),
  });
  assert.equal(reversed.baseChangedAt, at(30));
});

for (const [name, code, security, verdicts] of [
  ["both reviews", true, true, ["fail", "fail"]],
  ["the code review", true, false, ["fail", "skip"]],
  ["the security review", false, true, ["skip", "fail"]],
] as const) {
  test(`an older open finding in ${name} still fails, without a new request`, async (t) => {
    const run = await runReview(t, {
      comments: [...ourRequests(10), codexSummary(20, code, security)],
      events: [[changed(30)]],
      answer: codexSummary(55),
    });
    assert.deepEqual([run.code, run.security], verdicts);
    assert.deepEqual(run.posted, []);
  });
}

test("with an open finding, a request from before the base change still counts", async (t) => {
  const open = codexSummary(20, null, true);
  const run = await runReview(t, {
    comments: [
      ...ourRequests(10),
      { ...open, body: open.body.replace(HEAD_SHA, "b".repeat(40)) },
    ],
    events: [[changed(30)]],
    answer: codexSummary(55),
  });
  assert.deepEqual([run.code, run.security], ["skip", "fail"]);
  assert.deepEqual(run.posted, []);
});

for (const [minute, verdict] of [
  [20, "skip"],
  [35, "pass"],
] as const) {
  test(`a security receipt at minute ${minute} gives ${verdict} for a base change at minute 30`, async (t) => {
    const run = await runReview(t, {
      comments: [receipt(minute), codexSummary(40, false, null)],
      events: [[changed(30)]],
    });
    assert.deepEqual([run.code, run.security], ["pass", verdict]);
  });
}

for (const [name, world] of [
  ["the events can't be read", { eventsStatus: 500 }],
  [
    "there are more events than are read",
    { events: Array.from({ length: 51 }, () => []) },
  ],
  [
    "a base change has no time",
    { events: [[{ event: "base_ref_changed", created_at: null }]] },
  ],
] as const) {
  test(`no Codex result counts and nothing is requested when ${name}`, async (t) => {
    const run = await runReview(t, {
      comments: [codexSummary(20)],
      ...world,
    });
    assert.equal(run.baseChangedAt, null);
    assert.deepEqual(run.posted, []);
    assert.deepEqual([run.code, run.security], ["skip", "skip"]);
  });
}

test("a Codex state without a review summary is called unreadable", async (t) => {
  const state = codexSummary(20);
  const run = await runReview(t, {
    comments: [{ ...state, body: state.body.split("\n")[1] ?? "" }],
  });
  assert.equal(run.reasons.length, 2);
  for (const reason of run.reasons) assert.match(reason, /could not be read$/u);
});
