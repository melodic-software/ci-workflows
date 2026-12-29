import assert from "node:assert/strict";
import { test } from "node:test";

import { withBoundedRetryDetailed } from "./retry.ts";

const failing = (error: Error, calls: number[]) => async (context: { attempt: number }) => {
  calls.push(context.attempt);
  throw error;
};

test("an error that must not be retried is thrown at once", async () => {
  const error = new Error("final");
  const calls: number[] = [];
  await assert.rejects(withBoundedRetryDetailed(failing(error, calls), { maxAttempts: 3 }), error);
  assert.deepEqual(calls, [1]);
});

test("each retry is reported with its delay and reason, and the last error is thrown", async () => {
  const error = new Error("again");
  const calls: number[] = [];
  const events: unknown[] = [];
  const delays: number[] = [];
  let nowNs = 0n;
  await assert.rejects(
    withBoundedRetryDetailed(failing(error, calls), {
      maxAttempts: 3,
      shouldRetry: (_, attempt) =>
        attempt === 1 ? { retry: true, delayMs: 7 } : { retry: true, delayMs: 9, reason: "busy" },
      onRetry: (event) => events.push(event),
      monotonicNs: () => {
        nowNs += 1_000_000n;
        return nowNs;
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
    }),
    error,
  );
  assert.deepEqual(calls, [1, 2, 3]);
  assert.deepEqual(delays, [7, 9]);
  assert.deepEqual(events, [
    { attempt: 1, maxAttempts: 3, delayMs: 7, elapsedMs: 2, reason: "retry", error },
    { attempt: 2, maxAttempts: 3, delayMs: 9, elapsedMs: 4, reason: "busy", error },
  ]);
});
