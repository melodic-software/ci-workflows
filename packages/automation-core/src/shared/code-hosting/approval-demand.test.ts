import assert from "node:assert/strict";
import { test } from "node:test";

import {
  APPROVAL_DEMANDS,
  type ApprovalDemandSource,
  findApprovalDemand,
  formatApprovalDemand,
} from "./approval-demand.ts";

const BOT = { login: "github-actions[bot]", type: "Bot" };
const STATUS_TEXT_LIMIT = 140;

for (const [source, reason] of Object.entries(APPROVAL_DEMANDS)) {
  test(`the demand ${source} says in one sentence why it asks`, () => {
    const body = formatApprovalDemand(source as ApprovalDemandSource, "merge-approval");
    const created_at = "2026-01-02T03:04:05Z";
    assert.deepEqual(findApprovalDemand([{ user: BOT, body, created_at }]), {
      source,
      reason,
      createdAt: created_at,
    });
    assert.ok(body.includes(reason));
    assert.match(reason, /^[^.]+\.$/u);
    assert.ok(reason.length <= STATUS_TEXT_LIMIT);
  });
}

test("the newest demand of the automation counts, and nobody else can write one", () => {
  const write = (source: ApprovalDemandSource, created_at: string, user: object = BOT) => ({
    user,
    body: formatApprovalDemand(source, "merge-approval"),
    created_at,
  });
  const demand = findApprovalDemand([
    write("outside-text", "2026-01-02T00:00:00Z"),
    write("repair-agent", "2026-01-01T00:00:00Z"),
    write("outside-actor", "2026-01-03T00:00:00Z", { login: "someone", type: "User" }),
  ]);
  assert.equal(demand?.source, "outside-text");
  assert.equal(findApprovalDemand([{ user: BOT, body: "A person must approve this." }]), undefined);
});

test("a demand with an unknown source still asks", () => {
  const body = formatApprovalDemand("repair-agent", "merge-approval").replace(
    "source=repair-agent",
    "source=other",
  );
  assert.equal(findApprovalDemand([{ user: BOT, body }])?.source, "changed-comment");
});
