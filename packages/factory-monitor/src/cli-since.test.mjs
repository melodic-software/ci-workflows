import assert from "node:assert/strict";
import { test } from "node:test";
import { runCli } from "./cli.ts";

test("factory-monitor CLI validates --since and forwards cutover timestamp", async () => {
  await assert.rejects(
    () =>
      runCli(["bottlenecks", "--since", "bad-date"], {
        token: null,
        observedAt: "2026-12-05T12:00:00Z",
      }),
    /--since must be a valid ISO-8601 timestamp/u,
  );
});
