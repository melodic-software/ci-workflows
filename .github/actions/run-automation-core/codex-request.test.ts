import assert from "node:assert/strict";
import test from "node:test";
import { CODEX_BOT_USER_ID, CODEX_BOT_USER_LOGIN } from "#automation-core";
import { handleAwaitCodexFallback } from "./commands/codex-fallback-wait.ts";

const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const SECURITY_REQUEST = `@codex security review\n<!-- automation-codex-security-request:${HEAD_SHA} -->`;
const CODE_REQUEST = `@codex review\n<!-- automation-codex-code-request:${HEAD_SHA} -->`;
const OUR_BOT = {
  id: 41_898_282,
  login: "github-actions[bot]",
  type: "Bot",
};
const SOMEONE = { id: 5, login: "octocat", type: "User" };

interface Comment {
  readonly id: number;
  readonly user: {
    readonly id: number;
    readonly login: string;
    readonly type: string;
  };
  readonly body: string;
}

async function runWait(
  existing: readonly Comment[],
  options: { readonly postStatus?: number; readonly unlisted?: boolean } = {},
) {
  const comments = [...existing];
  const posted: string[] = [];
  let clock = 0;
  const fetchImpl = async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== "POST") return Response.json(comments);
    const { body } = JSON.parse(String(init.body)) as { body: string };
    posted.push(body);
    if (posted.length > 4) clock = Number.MAX_SAFE_INTEGER;
    const status = options.postStatus ?? 201;
    if (status === 201 && !options.unlisted) {
      comments.push({ id: 100 + posted.length, user: OUR_BOT, body });
    }
    return Response.json({}, { status });
  };
  const result = await handleAwaitCodexFallback({
    payloadFile: "",
    payload: {
      repository: "octo/repo",
      prNumber: 1,
      headSha: HEAD_SHA,
      needCodeReview: true,
      needSecurityReview: true,
      apiBaseUrl: "https://api.example.test",
    },
    token: "unused",
    fetchImpl: fetchImpl as typeof fetch,
    sleep: async (ms: number) => {
      clock += ms;
    },
    now: () => clock,
    warn: () => undefined,
  } as unknown as Parameters<typeof handleAwaitCodexFallback>[0]);
  return { posted, comments, reason: result.outputs?.["wait-reason"] };
}

const request = (user: Comment["user"], body: string, id = 1): Comment => ({
  id,
  user,
  body,
});

test("each review is requested once, and a rerun doesn't request it again", async () => {
  const first = await runWait([]);
  assert.deepEqual(first.posted, [SECURITY_REQUEST, CODE_REQUEST]);
  const second = await runWait(first.comments);
  assert.deepEqual(second.posted, []);
  assert.equal(second.reason, "codex-request-unacknowledged");
});

for (const [name, options] of [
  ["the new comment isn't listed yet", { unlisted: true }],
  ["the comment can't be posted", { postStatus: 403 }],
] as const) {
  test(`one run requests each review once when ${name}`, async () => {
    const { posted } = await runWait([], options);
    assert.deepEqual(posted, [SECURITY_REQUEST, CODE_REQUEST]);
  });
}

test("a request comment counts with carriage returns and outer space", async () => {
  const { posted } = await runWait([
    request(OUR_BOT, `${SECURITY_REQUEST.replace("\n", "\r\n")}\r\n`),
    request(OUR_BOT, CODE_REQUEST, 2),
  ]);
  assert.deepEqual(posted, []);
});

for (const [name, user, wrap] of [
  ["another account", SOMEONE, (body: string) => body],
  [
    "the Codex app",
    { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN, type: "Bot" },
    (body: string) => body,
  ],
  [
    "our bot, as part of a longer comment",
    OUR_BOT,
    (b: string) => `Note\n${b}`,
  ],
  [
    "our bot, for another commit",
    OUR_BOT,
    (body: string) => body.replace(HEAD_SHA, OTHER_SHA),
  ],
] as const) {
  test(`request text from ${name} isn't our request`, async () => {
    const { posted } = await runWait([
      request(user, wrap(SECURITY_REQUEST)),
      request(user, wrap(CODE_REQUEST), 2),
    ]);
    assert.deepEqual(posted, [SECURITY_REQUEST, CODE_REQUEST]);
  });
}
