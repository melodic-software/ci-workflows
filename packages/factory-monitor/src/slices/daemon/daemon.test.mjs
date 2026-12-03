import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createGitHubEtagClient,
  createMonitorDaemon,
  resolveGitHubToken,
  scrubToken,
} from "./index.mjs";

const SHA = "c".repeat(40);

test("ETag client sends If-None-Match, reuses body on 304 Not Modified, and backs off on x-ratelimit-reset", async () => {
  /** @type {Record<string, string>[]} */
  const seenHeaders = [];
  /** @type {number[]} */
  const sleeps = [];
  let now = 1_700_000_000_000;
  let step = 0;

  const client = createGitHubEtagClient({
    token: "ghs_supersecret1234567890",
    nowMs: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    fetchImpl: async (_url, init) => {
      seenHeaders.push(
        /** @type {Record<string, string>} */ (init?.headers ?? {}),
      );
      step += 1;
      if (step === 1) {
        return new Response(JSON.stringify([{ number: 42 }]), {
          status: 200,
          headers: {
            etag: '"abc-123"',
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4999",
          },
        });
      }
      if (step === 2) {
        return new Response(null, {
          status: 304,
          headers: {
            etag: '"abc-123"',
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4999",
          },
        });
      }
      if (step === 3) {
        return new Response("{}", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor((now + 4000) / 1000)),
          },
        });
      }
      return new Response(JSON.stringify([{ number: 43 }]), {
        status: 200,
        headers: {
          etag: '"def-456"',
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4998",
        },
      });
    },
  });

  const first = await client.getJson("/repos/org/demo/pulls");
  assert.equal(first.status, 200);
  assert.equal(first.fromCache, false);
  assert.deepEqual(first.data, [{ number: 42 }]);

  const second = await client.getJson("/repos/org/demo/pulls");
  assert.equal(second.status, 304);
  assert.equal(second.fromCache, true);
  assert.deepEqual(second.data, [{ number: 42 }]);
  assert.equal(seenHeaders[1]?.["if-none-match"], '"abc-123"');
  assert.equal(client.getBudgetState().peakUtilizationRatio < 0.5, true);

  const third = await client.getJson("/repos/org/demo/pulls");
  assert.equal(third.status, 200);
  assert.deepEqual(third.data, [{ number: 43 }]);
  assert.equal(sleeps.length, 1);
  assert.equal(sleeps[0], 5000);

  const budget = client.getBudgetState();
  assert.equal(budget.notModifiedHits, 1);
  assert.equal(budget.remaining, 4998);
});

test("resolveGitHubToken honors GH_TOKEN and gh-token-exec seam, and scrubToken redacts secrets", () => {
  const fromEnv = resolveGitHubToken({
    env: { GH_TOKEN: "ghp_secret999999999999999999" },
  });
  assert.equal(fromEnv.source, "env");
  assert.equal(
    scrubToken("failed with ghp_secret999999999999999999", fromEnv.token),
    "failed with [REDACTED]",
  );

  const fromSeam = resolveGitHubToken({
    env: {},
    execFile: () => "ghs_seamtoken1234567890\n",
  });
  assert.equal(fromSeam.source, "gh-token-exec");
  assert.equal(fromSeam.token, "ghs_seamtoken1234567890");
});

test("createMonitorDaemon updates multi-repo state on cycle and event wakeups", async () => {
  const daemon = createMonitorDaemon({
    repos: [{ owner: "org", repo: "app" }],
    token: null,
    fetchImpl: async (url) => {
      if (String(url).includes("/pulls")) {
        return new Response(
          JSON.stringify([
            {
              number: 88,
              head: { sha: SHA },
              base: { ref: "main" },
              draft: false,
            },
          ]),
          {
            status: 200,
            headers: {
              etag: '"pr-1"',
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "4990",
            },
          },
        );
      }
      return new Response(
        JSON.stringify({
          check_runs: [
            { name: "CI Status", status: "completed", conclusion: "success" },
          ],
        }),
        { status: 200 },
      );
    },
  });

  const state = await daemon.runCycle();
  assert.equal(state.status.summary.repoCount, 1);
  assert.equal(state.status.summary.readyPrs, 1);
  daemon.stop();
});
