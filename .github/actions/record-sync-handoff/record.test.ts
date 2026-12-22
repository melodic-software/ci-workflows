import assert from "node:assert/strict";
import test from "node:test";

import { classifySyncQueueState } from "./record.ts";

test("classifySyncQueueState classifies manual-review, async-auto-merge, and auto-merge-unarmed", () => {
  assert.equal(
    classifySyncQueueState({ AUTOMERGE: "false", ARMED: "true" }),
    "manual-review",
  );
  assert.equal(
    classifySyncQueueState({ AUTOMERGE: "true", ARMED: "true" }),
    "async-auto-merge",
  );
  assert.equal(
    classifySyncQueueState({ AUTOMERGE: "true", ARMED: "false" }),
    "auto-merge-unarmed",
  );
});
