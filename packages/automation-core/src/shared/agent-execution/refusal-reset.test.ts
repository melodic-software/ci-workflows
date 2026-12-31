import assert from "node:assert/strict";
import { test } from "node:test";

import * as fc from "fast-check";

import { classifyExecutionFailure, parseAgentStream, refusalResetsAt } from "./index.ts";

const limitEvent = fc.record({
  type: fc.constant("rate_limit_event"),
  rate_limit_info: fc.record({
    status: fc.constantFrom("allowed", "allowed_warning", "rejected"),
    rateLimitType: fc.constantFrom("five_hour", "seven_day", "a_new_window"),
    resetsAt: fc.option(fc.integer({ min: 1_780_000_000, max: 1_900_000_000 }), {
      nil: undefined,
    }),
  }),
});
const RETRY = { type: "system", subtype: "api_retry" };
const ended = (status: number | undefined, text: string) => ({
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: status,
  result: text,
});
const LIMIT_END = ended(429, "You've hit your weekly limit");

function reportedReset(events: readonly object[]): string | null {
  const { limitRejected, resetsAt, apiErrorStatus, harnessProblems } = parseAgentStream(
    events.map((event) => JSON.stringify(event)).join("\n"),
  );
  const { failureClass } = classifyExecutionFailure({
    exitCode: 1,
    limitRejected,
    apiErrorStatus,
    harnessProblems,
  });
  return refusalResetsAt({ failureClass, limitRejected, resetsAt });
}

test("the reported time is the one that the last refusal names, or unknown", async () => {
  await fc.assert(
    fc.property(
      fc.array(limitEvent, { minLength: 1, maxLength: 5 }),
      fc.constantFrom(RETRY, LIMIT_END),
      (events, end) => {
        const last = events.at(-1)?.rate_limit_info;
        const expected =
          last?.status === "rejected" && last.resetsAt !== undefined
            ? new Date(last.resetsAt * 1000).toISOString()
            : null;
        assert.equal(reportedReset([...events, end]), expected);
      },
    ),
  );
});

test("a login error or a crash names no time, whatever the limit events said before", async () => {
  await fc.assert(
    fc.property(
      fc.array(limitEvent, { maxLength: 5 }),
      fc.constantFrom(
        ended(401, "Invalid API key"),
        ended(403, "Forbidden"),
        ended(529, "Overloaded"),
        { type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"] },
      ),
      (events, end) => {
        assert.equal(reportedReset([...events, end]), null);
      },
    ),
  );
});
