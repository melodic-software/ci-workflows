import assert from "node:assert/strict";
import { test } from "node:test";

import * as fc from "fast-check";

import { describeWait, earliestReset, limitRefusal, type RunOutcome } from "./limit-refusal.ts";

const time = fc
  .date({ min: new Date("2026-01-01"), max: new Date("2030-01-01"), noInvalidDate: true })
  .map((date) => date.toISOString());
const refused = fc.record<RunOutcome>({
  result: fc.constantFrom("failure", "cancelled"),
  failureClass: fc.constantFrom("rate-limit", "credit-stop"),
  handoff: fc.boolean(),
  resetsAt: fc.option(time, { nil: undefined }),
});
const failedOtherwise = fc.record<RunOutcome>({
  result: fc.constant("failure"),
  failureClass: fc.constantFrom("auth", "shell-failed", "timeout", "overloaded", ""),
  resetsAt: fc.option(time, { nil: undefined }),
});
const RESULT: RunOutcome = { result: "success", failureClass: "" };
const SKIPPED: RunOutcome = { result: "skipped", failureClass: "" };

const mixedWith = (other: fc.Arbitrary<RunOutcome>) =>
  fc
    .tuple(fc.array(refused, { maxLength: 4 }), other)
    .chain(([runs, one]) => fc.shuffledSubarray([...runs, one], { minLength: runs.length + 1 }));

test("refused runs give the earliest time that one of them names, in any order", async () => {
  await fc.assert(
    fc.property(fc.array(refused, { minLength: 1, maxLength: 5 }), (runs) => {
      const [earliest = null] = runs.flatMap((run) => run.resetsAt ?? []).sort();
      assert.deepEqual(limitRefusal([...runs, SKIPPED]), { resetsAt: earliest });
      assert.deepEqual(limitRefusal([SKIPPED, ...runs.toReversed()]), { resetsAt: earliest });
    }),
  );
});

test("a result ends the refusal of the other runs", async () => {
  await fc.assert(
    fc.property(mixedWith(fc.constant(RESULT)), (runs) => {
      assert.equal(limitRefusal(runs), undefined);
    }),
  );
});

test("a run that failed for another reason is no refusal", async () => {
  await fc.assert(
    fc.property(mixedWith(failedOtherwise), (runs) => {
      assert.equal(limitRefusal(runs), undefined);
    }),
  );
});

test("no run, or only skipped ones, is no refusal", () => {
  assert.equal(limitRefusal(undefined), undefined);
  assert.equal(limitRefusal([]), undefined);
  assert.equal(limitRefusal([SKIPPED]), undefined);
});

test("text that is no time counts as unknown", () => {
  assert.equal(earliestReset([{ resetsAt: "soon" }, { resetsAt: "" }, {}]), null);
});

test("the text of a wait names the time, or says that nobody knows it", () => {
  assert.equal(
    describeWait({ resetsAt: "2026-12-11T08:00:00.000Z" }),
    "Waits for quota until 2026-12-11T08:00:00Z",
  );
  for (const resetsAt of [null, undefined, ""]) {
    assert.equal(describeWait({ resetsAt }), "Waits for quota, end unknown");
  }
});
