import assert from "node:assert/strict";
import test from "node:test";

import {
  CODEX_BOT_USER_ID,
  CODEX_BOT_USER_LOGIN,
} from "#shared/kernel/index.ts";
import {
  extractCodexReviewStates,
  parseCodexReviewStateFromBody,
} from "./codex-comment-parser.ts";

const CODEX = { id: CODEX_BOT_USER_ID, login: CODEX_BOT_USER_LOGIN };
const STATE = {
  code_review: {
    commit_sha: "a".repeat(40),
    status: "completed",
    has_any_findings: false,
    has_unresolved_findings: false,
  },
  security_review: null,
};

for (const [name, pad] of [
  ["no-break space", "\u00a0"],
  ["vertical tab", "\v"],
  ["form feed", "\f"],
  ["byte order mark", "\ufeff"],
  ["line separator", "\u2028"],
] as const) {
  test(`a Codex review state padded with a ${name} still parses`, () => {
    const json = JSON.stringify(STATE);
    const bodies = [` ${pad}${json} `, ` ${json}${pad}`].map(
      (payload) => `<!-- codex-review-state:v1${payload}-->`,
    );
    const parsed = { found: true, state: STATE, error: "" };
    assert.deepEqual(bodies.map(parseCodexReviewStateFromBody), [
      parsed,
      parsed,
    ]);

    const states = extractCodexReviewStates({
      expectedBotUserId: CODEX_BOT_USER_ID,
      comments: bodies.map((body, id) => ({ id, body, user: CODEX })),
    });
    assert.deepEqual(
      states
        .slice(0, 2)
        .map(({ ok, state, reason }) => ({ ok, state, reason })),
      [
        { ok: true, state: STATE, reason: "" },
        { ok: true, state: STATE, reason: "" },
      ],
    );
  });
}
