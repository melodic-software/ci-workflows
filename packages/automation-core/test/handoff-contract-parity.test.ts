import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  HANDOFF_REASONS,
  handoffReason,
  isCreditStop,
  judgeLeg,
  linesToMessages,
} from "#shared/agent-execution/index.ts";
import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

const require = createRequire(import.meta.url);
const repoRoot = findRepoRoot();
const modernContract = require(
  path.join(repoRoot, ".github", "actions", "run-automation-core", "handoff-contract.cjs"),
);

test("run-automation-core/handoff-contract.cjs preserves exported surface and behavioral contract", () => {
  assert.deepEqual(
    Object.keys(modernContract).sort((a, b) => a.localeCompare(b)),
    [
      "HANDOFF_REASONS",
      "handoffReason",
      "isCreditStop",
      "judgeLeg",
      "leg",
      "linesToMessages",
      "next",
      "start",
    ],
  );
  assert.deepEqual(modernContract.HANDOFF_REASONS, HANDOFF_REASONS);

  const legs = [{ leg: "api-key" }, { leg: "subscription" }, { leg: "fallback" }] as const;
  const classes = ["", "credit-stop", "auth", "rate-limit", "overloaded", "max-turns", "timeout"];
  const statuses = [null, 400, 401, 402, 403, 429, 529];
  const flagSets = [
    { fallbackReady: false, limitStop: false, creditStop: false },
    { fallbackReady: true, limitStop: false, creditStop: false },
    { fallbackReady: true, limitStop: true, creditStop: false },
    { fallbackReady: true, limitStop: false, creditStop: true },
  ];

  for (const leg of legs) {
    for (const failureClass of classes) {
      for (const status of statuses) {
        for (const flags of flagSets) {
          assert.equal(
            modernContract.handoffReason(leg, failureClass, status, flags),
            handoffReason(leg, failureClass, status, flags),
            JSON.stringify({ leg, failureClass, status, flags }),
          );
        }
      }
    }
  }

  assert.equal(
    modernContract.handoffReason({ leg: "api-key" }, "credit-stop", 400, {}),
    "credit-stop",
  );
  assert.equal(modernContract.handoffReason({ leg: "api-key" }, "auth", 401, {}), "auth");
  assert.equal(
    modernContract.handoffReason({ leg: "subscription" }, "rate-limit", 429, {
      fallbackReady: true,
      limitStop: true,
    }),
    "limit-stop",
  );
  assert.equal(
    modernContract.handoffReason({ leg: "subscription" }, "rate-limit", 429, {
      fallbackReady: false,
      limitStop: true,
    }),
    "",
  );
  assert.equal(
    modernContract.handoffReason({ leg: "fallback" }, "rate-limit", 429, {
      fallbackReady: true,
      limitStop: true,
    }),
    "",
  );

  const sampleJsonl = [
    JSON.stringify({ type: "system", subtype: "init" }),
    "non-json-noise",
    JSON.stringify({ type: "assistant", error: "billing_error", message: { content: [] } }),
    JSON.stringify({
      type: "result",
      is_error: true,
      api_error_status: 400,
      usage: { output_tokens: 0 },
      result:
        "You have reached your specified workspace API usage limits. You will regain access on 2026-12-20 at 14:30 UTC.",
    }),
  ].join("\n");

  const modernMessages = modernContract.linesToMessages(sampleJsonl);
  assert.deepEqual(modernMessages, linesToMessages(sampleJsonl));
  assert.equal(modernMessages.length, 3);
  assert.equal(
    modernContract.isCreditStop(modernMessages, { exitCode: 1 }),
    isCreditStop(modernMessages, { exitCode: 1 }),
  );
  assert.equal(modernContract.isCreditStop(modernMessages, { exitCode: 1 }), true);
});

test("run-automation-core/handoff-contract.cjs judgeLeg matches agent-execution across rate-limit, credit-stop, success, and limitResets transcripts", () => {
  const sampleJsonl = [
    JSON.stringify({ type: "system", subtype: "init" }),
    JSON.stringify({ type: "assistant", error: "billing_error", message: { content: [] } }),
    JSON.stringify({
      type: "result",
      is_error: true,
      api_error_status: 400,
      usage: { output_tokens: 0 },
      result:
        "You have reached your specified workspace API usage limits. You will regain access on 2026-12-20 at 14:30 UTC.",
    }),
  ].join("\n");
  const modernMessages = modernContract.linesToMessages(sampleJsonl);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-parity-"));
  try {
    const scenarios: readonly {
      readonly name: string;
      readonly messages: readonly Record<string, unknown>[];
      readonly leg: { readonly leg: string };
      readonly exitCode: number;
      readonly timedOut: boolean;
      readonly limitResets?: string | null;
      readonly expectedClass: string;
      readonly expectedResets: string | null;
    }[] = [
      {
        name: "api-key credit-stop with regain access timestamp",
        messages: modernMessages,
        leg: { leg: "api-key" },
        exitCode: 1,
        timedOut: false,
        expectedClass: "credit-stop",
        expectedResets: "2026-12-20T14:30:00Z",
      },
      {
        name: "subscription rejected rate_limit_event with camelCase resetsAt as last event",
        messages: [
          { type: "system", subtype: "init" },
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rateLimitType: "five_hour",
              resetsAt: 1767225600,
            },
          },
        ],
        leg: { leg: "subscription" },
        exitCode: 1,
        timedOut: true,
        expectedClass: "rate-limit",
        expectedResets: "2026-01-01T00:00:00Z",
      },
      {
        name: "api-key rejected rate_limit_event stays timeout when timed out",
        messages: [
          { type: "system", subtype: "init" },
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rateLimitType: "five_hour",
              resetsAt: 1767225600,
            },
          },
        ],
        leg: { leg: "api-key" },
        exitCode: 1,
        timedOut: true,
        expectedClass: "timeout",
        expectedResets: null,
      },
      {
        name: "subscription rejected rate_limit_event with snake_case resets_at as last event",
        messages: [
          { type: "system", subtype: "init" },
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rate_limit_type: "seven_day",
              resets_at: 1767830400,
            },
          },
        ],
        leg: { leg: "subscription" },
        exitCode: 1,
        timedOut: false,
        expectedClass: "rate-limit",
        expectedResets: "2026-01-08T00:00:00Z",
      },
      {
        name: "subscription rejected rate_limit_event followed by assistant message stays timeout",
        messages: [
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rateLimitType: "five_hour",
              resetsAt: 1767225600,
            },
          },
          {
            type: "assistant",
            message: { content: [{ type: "text", text: "Continuing work." }] },
          },
        ],
        leg: { leg: "subscription" },
        exitCode: 1,
        timedOut: true,
        expectedClass: "timeout",
        expectedResets: null,
      },
      {
        name: "subscription allowed rate_limit_event stays timeout",
        messages: [
          {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "allowed",
              rateLimitType: "five_hour",
              resetsAt: 1767225600,
            },
          },
        ],
        leg: { leg: "subscription" },
        exitCode: 1,
        timedOut: true,
        expectedClass: "timeout",
        expectedResets: null,
      },
      {
        name: "clean exitCode 0 with non-error result succeeds",
        messages: [{ type: "result", subtype: "success", is_error: false, num_turns: 2 }],
        leg: { leg: "subscription" },
        exitCode: 0,
        timedOut: false,
        expectedClass: "",
        expectedResets: null,
      },
      {
        name: "explicit non-null limitResets overrides failureClass and resets",
        messages: [{ type: "system", subtype: "init" }],
        leg: { leg: "subscription" },
        exitCode: 1,
        timedOut: false,
        limitResets: "2026-01-02T03:04:05Z",
        expectedClass: "rate-limit",
        expectedResets: "2026-01-02T03:04:05Z",
      },
    ];

    for (let i = 0; i < scenarios.length; i += 1) {
      const scenario = scenarios[i];
      if (scenario === undefined) continue;
      const execFile = path.join(tmp, `exec-${i}.json`);
      fs.writeFileSync(execFile, JSON.stringify(scenario.messages), "utf8");
      const input = {
        leg: scenario.leg,
        executionFile: execFile,
        exitCode: scenario.exitCode,
        timedOut: scenario.timedOut,
        ...(scenario.limitResets === undefined ? {} : { limitResets: scenario.limitResets }),
      };
      const modern = modernContract.judgeLeg(input);
      const coreResult = judgeLeg(input);
      assert.deepEqual(modern, coreResult, scenario.name);
      assert.equal(modern.failureClass, scenario.expectedClass, `${scenario.name} class`);
      assert.equal(modern.resets, scenario.expectedResets, `${scenario.name} resets`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
