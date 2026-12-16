import assert from "node:assert/strict";
import { test } from "node:test";

import { runCli } from "./cli.ts";
import { resolveCollectionConfig } from "./cli-args.ts";

test("collection defaults resolve option, then environment, then config file, then built-in default", () => {
  const file = { enabled: true, pollIntervalMs: 90_000, budgetReserve: 300 };
  const env = {
    AUTOMATION_CONSOLE_ENABLED: "off",
    AUTOMATION_CONSOLE_INTERVAL: "600",
    AUTOMATION_CONSOLE_BUDGET_RESERVE: "500",
  };

  assert.deepEqual(
    resolveCollectionConfig(
      { interval: "120", "budget-reserve": "100" },
      env,
      file,
    ),
    { enabled: false, pollIntervalMs: 120_000, budgetReserve: 100 },
  );
  assert.deepEqual(resolveCollectionConfig({}, env, file), {
    enabled: false,
    pollIntervalMs: 600_000,
    budgetReserve: 500,
  });
  assert.deepEqual(resolveCollectionConfig({}, {}, file), {
    enabled: true,
    pollIntervalMs: 90_000,
    budgetReserve: 300,
  });
  assert.deepEqual(resolveCollectionConfig({}, {}, { enabled: false }), {
    enabled: false,
    pollIntervalMs: 60_000,
  });
  assert.deepEqual(
    resolveCollectionConfig({}, { AUTOMATION_CONSOLE_ENABLED: "ON" }, {}),
    { enabled: true, pollIntervalMs: 60_000 },
  );
});

test("invalid collection environment values fail at startup", () => {
  for (const env of [
    { AUTOMATION_CONSOLE_ENABLED: "maybe" },
    { AUTOMATION_CONSOLE_INTERVAL: "abc" },
    { AUTOMATION_CONSOLE_INTERVAL: "0" },
    { AUTOMATION_CONSOLE_BUDGET_RESERVE: "-1" },
  ]) {
    assert.throws(() => resolveCollectionConfig({}, env, {}), RangeError);
  }
});

test("dashboard --serve started with collection off sends no GitHub requests and reports paused", async () => {
  let requests = 0;
  const result = await runCli(
    [
      "dashboard",
      "--serve",
      "--org",
      "acme",
      "--port",
      "0",
      "--once",
      "--json",
    ],
    {
      token: null,
      env: { AUTOMATION_CONSOLE_ENABLED: "off" },
      log: () => {},
      fetchImpl: async () => {
        requests += 1;
        return new Response("[]", { status: 200 });
      },
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(requests, 0);
  const payload = JSON.parse(result.stdout) as {
    readonly collection: string;
    readonly cycleCount: number;
  };
  assert.equal(payload.collection, "paused");
  assert.equal(payload.cycleCount, 0);
});
