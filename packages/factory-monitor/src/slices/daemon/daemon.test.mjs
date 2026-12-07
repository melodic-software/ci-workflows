import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  createGitHubEtagClient,
  createGitHubRepoConfigProvider,
  createMonitorDaemon,
  discoverOrgRepositories,
  fetchRepoSnapshot,
  loadMonitorConfig,
  parseTokenCommand,
  resolveGitHubToken,
  scrubToken,
  summarizeFactoryConfig,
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
      const target = String(url);
      if (target.endsWith("/pulls?state=open&per_page=50")) {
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
      if (target.endsWith("/pulls/88")) {
        return new Response(JSON.stringify({ number: 88, mergeable: true }), {
          status: 200,
        });
      }
      if (target.endsWith("/pulls/88/reviews?per_page=100")) {
        return new Response(
          JSON.stringify([{ user: { login: "owner" }, state: "APPROVED" }]),
          { status: 200 },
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

test("createMonitorDaemon preserves UNKNOWN mergeability, detects GraphQL blockers, and survives failed background cycles", async () => {
  let failCycle = false;
  /** @type {string | null} */
  let mergeableState = null;

  const daemon = createMonitorDaemon({
    repos: [{ owner: "org", repo: "app" }],
    token: "test-auth-value",
    fetchImpl: async (url) => {
      if (failCycle) {
        return new Response("down", { status: 404 });
      }
      const target = String(url);
      if (target.endsWith("/pulls?state=open&per_page=50")) {
        return new Response(
          JSON.stringify([
            {
              number: 90,
              head: { sha: SHA },
              base: { ref: "main" },
              draft: false,
            },
          ]),
          { status: 200 },
        );
      }
      if (target.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 90,
                      mergeable: mergeableState ?? "UNKNOWN",
                      reviewDecision: "CHANGES_REQUESTED",
                      reviewThreads: {
                        nodes: [
                          {
                            id: "PRRT_1",
                            isResolved: false,
                            isOutdated: false,
                            path: "src/index.mjs",
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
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

  const initial = await daemon.start();
  assert.equal(initial.status.summary.readyPrs, 0);
  assert.equal(initial.status.summary.blockedPrs, 1);

  const cycleErrors = [];
  daemon.events.on("cycle-error", (err) => {
    cycleErrors.push(err);
  });
  failCycle = true;
  daemon.triggerEvent("test-failure");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(cycleErrors.length, 1);
  assert.match(daemon.getState().lastError ?? "", /GitHub API HTTP 404/u);
  assert.equal(daemon.getState().status.summary.blockedPrs, 1);

  failCycle = false;
  mergeableState = "CONFLICTING";
  const recovered = await daemon.runCycle();
  assert.equal(recovered.lastError, null);
  assert.equal(recovered.errors.length, 0);
  assert.equal(recovered.status.summary.blockedPrs, 1);
  daemon.stop();
});

test("createMonitorDaemon isolates per-repo fetchRepo failures and retains prior good snapshots", async () => {
  let failBroken = false;
  const daemon = createMonitorDaemon({
    repos: [
      { owner: "org", repo: "ok", maxConcurrent: 6 },
      { owner: "org", repo: "flaky" },
    ],
    token: null,
    fetchRepo: async (target, observedAt) => {
      if (target.repo === "flaky" && failBroken) {
        throw new Error("transient upstream outage");
      }
      return {
        owner: target.owner,
        repo: target.repo,
        observedAt,
        prs: [],
        maxConcurrent: target.maxConcurrent ?? 4,
      };
    },
  });

  const first = await daemon.runCycle();
  assert.equal(first.status.summary.repoCount, 2);
  assert.equal(first.errors.length, 0);

  failBroken = true;
  const partial = await daemon.runCycle();
  assert.equal(partial.status.summary.repoCount, 2);
  assert.equal(partial.errors.length, 1);
  assert.equal(partial.errors[0]?.repository, "org/flaky");
  assert.match(partial.errors[0]?.message ?? "", /transient upstream outage/u);
  daemon.stop();
});

test("createMonitorDaemon marks PR with unknown REST mergeability as WAITING rather than READY", async () => {
  const daemon = createMonitorDaemon({
    repos: [{ owner: "org", repo: "app" }],
    token: null,
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/pulls?state=open&per_page=50")) {
        return new Response(
          JSON.stringify([
            {
              number: 91,
              head: { sha: SHA },
              base: { ref: "main" },
              draft: false,
            },
          ]),
          { status: 200 },
        );
      }
      if (target.endsWith("/pulls/91")) {
        return new Response(JSON.stringify({ number: 91, mergeable: null }), {
          status: 200,
        });
      }
      if (target.endsWith("/pulls/91/reviews?per_page=100")) {
        return new Response(JSON.stringify([]), { status: 200 });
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
  assert.equal(state.status.summary.readyPrs, 0);
  assert.equal(state.status.summary.waitingPrs, 1);
  daemon.stop();
});

test("resolveGitHubToken enforces --token-cmd failure, gh-token-exec policy refusal, ENOENT/opt-in gh fallback, and config-file tokenCmd rejection", () => {
  assert.deepEqual(parseTokenCommand('gh auth "token"'), [
    "gh",
    "auth",
    "token",
  ]);
  assert.throws(() => parseTokenCommand('gh "unterminated'), RangeError);

  const cmdToken = ["ghs", "fromcmdtoken1234567890"].join("_");
  const fromCmd = resolveGitHubToken({
    env: {},
    tokenCmd: "custom-vault read github-token",
    execFile: (file, args) => {
      assert.equal(file, "custom-vault");
      assert.deepEqual(args, ["read", "github-token"]);
      return `${cmdToken}\n`;
    },
  });
  assert.equal(fromCmd.source, "token-cmd");
  assert.equal(fromCmd.token, cmdToken);

  const envFallbackToken = ["ghp", "shouldnotuse9999999999"].join("_");
  const cmdFailed = resolveGitHubToken({
    env: { GH_TOKEN: envFallbackToken },
    tokenCmd: "custom-vault read github-token",
    execFile: () => {
      throw new Error("vault exit 1");
    },
  });
  assert.equal(cmdFailed.source, "token-cmd-failed");
  assert.equal(cmdFailed.token, null);

  let ghCalledOnPolicyRefusal = false;
  const refusedByBroker = resolveGitHubToken({
    env: {},
    execFile: (file) => {
      if (file === "gh-token-exec") return "";
      ghCalledOnPolicyRefusal = true;
      return ["gho", "unexpected9999999999"].join("_");
    },
  });
  assert.equal(ghCalledOnPolicyRefusal, false);
  assert.equal(refusedByBroker.source, "unauthenticated");
  assert.equal(refusedByBroker.token, null);

  const cliToken = ["gho", "directcli1234567890"].join("_");
  const fromGhOptIn = resolveGitHubToken({
    env: { FACTORY_MONITOR_ALLOW_GH_AUTH_FALLBACK: "1" },
    execFile: (file, args) => {
      if (file === "gh-token-exec") return "";
      assert.equal(file, "gh");
      assert.deepEqual(args, ["auth", "token"]);
      return `${cliToken}\n`;
    },
  });
  assert.equal(fromGhOptIn.source, "gh-auth-token");
  assert.equal(fromGhOptIn.token, cliToken);

  const fromGhFallback = resolveGitHubToken({
    env: {},
    execFile: (file, args) => {
      if (file === "gh-token-exec") {
        const err = new Error("spawn gh-token-exec ENOENT");
        Object.assign(err, { code: "ENOENT" });
        throw err;
      }
      assert.equal(file, "gh");
      assert.deepEqual(args, ["auth", "token"]);
      return `${cliToken}\n`;
    },
  });
  assert.equal(fromGhFallback.source, "gh-auth-token");
  assert.equal(fromGhFallback.token, cliToken);

  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-monitor-cfg-"));
  try {
    const badCfgPath = path.join(dir, "monitor.json");
    writeFileSync(
      badCfgPath,
      JSON.stringify({ org: "acme", tokenCmd: "echo nope" }),
    );
    assert.throws(
      () => loadMonitorConfig(badCfgPath),
      /tokenCmd is not allowed in monitor config files/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("summarizeFactoryConfig and discoverOrgRepositories adapt to valid, divergent, and missing .factory.json with ETag caching", async () => {
  const validConfig = JSON.stringify({
    schemaVersion: 1,
    runner: { default: "ubuntu-24.04" },
    stages: {
      intake: { enabled: true },
      work: { enabled: true },
      "code-review": { enabled: true },
      "security-review": { enabled: true },
      "merge-risk": { enabled: false },
    },
    routing: {
      defaultAdapter: "claude",
      stages: {
        "security-review": { adapter: "codex", model: "gpt-5" },
      },
    },
    conveyor: {
      conwip: { enabled: true, lowWater: 2, highWater: 6 },
    },
  });
  const divergentConfig = JSON.stringify({
    schemaVersion: 1,
    reviewers: ["platform-team", "sec-bot"],
    stages: {
      work: { enabled: true },
      "code-review": { enabled: true },
    },
    routing: { defaultAdapter: "gemini" },
    conveyor: { conwip: { enabled: true, lowWater: 1, highWater: 3 } },
  });

  const validSummary = summarizeFactoryConfig(
    "acme/alpha",
    validConfig,
  ).summary;
  assert.equal(validSummary.hasFactoryConfig, true);
  assert.equal(validSummary.configValid, true);
  assert.equal(validSummary.conwipEnabled, true);
  assert.equal(validSummary.conwipLowWater, 2);
  assert.equal(validSummary.conwipHighWater, 6);
  assert.equal(validSummary.defaultAdapter, "claude");
  assert.ok(validSummary.enabledStages.includes("work"));
  assert.ok(
    validSummary.configuredReviewers.includes("security-review:codex/gpt-5"),
  );

  const divergentSummary = summarizeFactoryConfig(
    "acme/beta",
    divergentConfig,
  ).summary;
  assert.equal(divergentSummary.hasFactoryConfig, true);
  assert.equal(divergentSummary.configValid, false);
  assert.ok(divergentSummary.configError !== null);
  assert.equal(divergentSummary.conwipHighWater, 3);
  assert.equal(divergentSummary.defaultAdapter, "gemini");
  assert.ok(divergentSummary.configuredReviewers.includes("platform-team"));

  let inFlight = 0;
  let maxInFlight = 0;
  let orgCalls = 0;

  const client = createGitHubEtagClient({
    token: "test-token",
    fetchImpl: async (url, init) => {
      const target = String(url);
      const headers = /** @type {Record<string, string>} */ (
        init?.headers ?? {}
      );
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;

      if (target.includes("/orgs/acme/repos")) {
        orgCalls += 1;
        if (headers["if-none-match"] === '"org-v1"') {
          return new Response(null, {
            status: 304,
            headers: {
              etag: '"org-v1"',
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "4995",
            },
          });
        }
        return new Response(
          JSON.stringify([
            {
              name: "alpha",
              owner: { login: "acme" },
              archived: false,
              disabled: false,
              default_branch: "main",
            },
            {
              name: "beta",
              owner: { login: "acme" },
              archived: false,
              disabled: false,
              default_branch: "main",
            },
            {
              name: "no-factory",
              owner: { login: "acme" },
              archived: false,
              disabled: false,
              default_branch: "main",
            },
            {
              name: "legacy-archived",
              owner: { login: "acme" },
              archived: true,
              disabled: false,
              default_branch: "main",
            },
          ]),
          {
            status: 200,
            headers: {
              etag: '"org-v1"',
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "4995",
            },
          },
        );
      }
      if (target.endsWith("/repos/acme/alpha/contents/.factory.json")) {
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from(validConfig, "utf8").toString("base64"),
          }),
          { status: 200, headers: { etag: '"alpha-cfg"' } },
        );
      }
      if (target.endsWith("/repos/acme/beta/contents/.factory.json")) {
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from(divergentConfig, "utf8").toString("base64"),
          }),
          { status: 200, headers: { etag: '"beta-cfg"' } },
        );
      }
      return new Response(JSON.stringify({ message: "Not Found" }), {
        status: 404,
      });
    },
  });

  const provider = createGitHubRepoConfigProvider(client);
  const first = await discoverOrgRepositories({
    client,
    org: "acme",
    configProvider: provider,
    concurrency: 2,
  });

  assert.equal(first.scannedRepoCount, 4);
  assert.equal(first.activeRepoCount, 3);
  assert.equal(first.skippedWithoutConfig, 1);
  assert.deepEqual(
    first.repositories.map((r) => `${r.owner}/${r.repo}`),
    ["acme/alpha", "acme/beta"],
  );
  assert.equal(first.repositories[0]?.maxConcurrent, undefined);
  assert.equal(first.repositories[1]?.maxConcurrent, undefined);
  assert.equal(first.conventions[0]?.conwipHighWater, 6);
  assert.equal(first.conventions[1]?.conwipHighWater, 3);
  assert.equal(first.conventions.length, 2);
  assert.ok(maxInFlight <= 2);

  const second = await discoverOrgRepositories({
    client,
    org: "acme",
    configProvider: provider,
    concurrency: 2,
  });
  assert.equal(orgCalls, 2);
  assert.equal(second.repositories.length, 2);
  assert.ok(client.getBudgetState().notModifiedHits >= 1);
});

test("createMonitorDaemon with --org fetches PR ages, agent-ready issues, and conventions", async () => {
  const cfg = JSON.stringify({
    schemaVersion: 1,
    stages: {
      intake: { enabled: true },
      work: { enabled: true },
      "code-review": { enabled: true },
    },
    conveyor: { conwip: { enabled: true, lowWater: 2, highWater: 5 } },
  });

  const daemon = createMonitorDaemon({
    repos: [],
    org: "acme",
    token: "ghs_org_monitor_token",
    nowMs: () => Date.parse("2026-12-05T12:00:00Z"),
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.includes("/orgs/acme/repos")) {
        return new Response(
          JSON.stringify([
            {
              name: "svc",
              owner: { login: "acme" },
              archived: false,
              default_branch: "main",
            },
          ]),
          {
            status: 200,
            headers: {
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "4900",
            },
          },
        );
      }
      if (target.endsWith("/repos/acme/svc/contents/.factory.json")) {
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from(cfg, "utf8").toString("base64"),
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/pulls?state=open&per_page=50")) {
        return new Response(
          JSON.stringify([
            {
              number: 101,
              created_at: "2026-12-01T12:00:00Z",
              updated_at: "2026-12-05T10:00:00Z",
              head: { sha: SHA },
              base: { ref: "main" },
              draft: false,
            },
          ]),
          { status: 200 },
        );
      }
      if (target.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (String(body.query).includes("MonitorOpenPrs")) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  pullRequests: {
                    nodes: [
                      {
                        number: 101,
                        mergeable: "MERGEABLE",
                        reviewDecision: "APPROVED",
                        reviewThreads: { nodes: [] },
                      },
                    ],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                issues: {
                  nodes: [
                    {
                      number: 1,
                      issueFieldValues: {
                        nodes: [
                          {
                            name: "agent-ready",
                            field: { name: "Work status" },
                          },
                        ],
                      },
                    },
                    {
                      number: 2,
                      issueFieldValues: {
                        nodes: [
                          {
                            name: "agent-ready",
                            field: { name: "Work status" },
                          },
                        ],
                      },
                    },
                    {
                      number: 3,
                      issueFieldValues: {
                        nodes: [
                          { name: "backlog", field: { name: "Work status" } },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (target.includes("/issues?")) {
        throw new Error(`unexpected legacy REST issues fetch: ${target}`);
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
  assert.equal(state.status.repositories[0]?.openReadyIssues, 2);
  assert.equal(state.status.repositories[0]?.maxConcurrent, 4);
  assert.equal(state.repoConventions[0]?.conwipHighWater, 5);
  assert.equal(state.status.repositories[0]?.oldestPrAgeMs, 4 * 86_400_000);
  assert.equal(state.repoConventions.length, 1);
  assert.equal(state.collector.discoveryMode, "org");
  assert.equal(state.collector.org, "acme");
  assert.equal(
    state.bottlenecks.bottlenecks.some(
      (b) => b.category === "pr-age" && b.severity === "high",
    ),
    true,
  );
  daemon.stop();
});

test("createMonitorDaemon retries failed org discovery next cycle, preserves errored repos on rediscovery, refreshes explicit conventions, and records issue-fetch errors", async () => {
  let orgCalls = 0;
  let orgDown = true;
  let alphaConfigBroken = false;
  let prunedArchived = false;
  let explicitConfigReads = 0;
  /** @param {number} highWater */
  const baseCfg = (highWater) =>
    JSON.stringify({
      schemaVersion: 1,
      stages: { work: { enabled: true }, "code-review": { enabled: true } },
      conveyor: { conwip: { enabled: true, lowWater: 1, highWater } },
    });

  const daemon = createMonitorDaemon({
    repos: [{ owner: "acme", repo: "pinned" }],
    org: "acme",
    token: "ghs_org_retry_token",
    discoveryIntervalCycles: 2,
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.includes("/orgs/acme/repos")) {
        orgCalls += 1;
        if (orgDown) {
          return new Response("upstream rejected", { status: 422 });
        }
        return new Response(
          JSON.stringify([
            { name: "alpha", owner: { login: "acme" }, archived: false },
            {
              name: "pruned",
              owner: { login: "acme" },
              archived: prunedArchived,
            },
          ]),
          { status: 200 },
        );
      }
      if (target.endsWith("/repos/acme/alpha/contents/.factory.json")) {
        if (alphaConfigBroken) {
          return new Response("transient failure", { status: 422 });
        }
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from(baseCfg(5), "utf8").toString("base64"),
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/repos/acme/pruned/contents/.factory.json")) {
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from(baseCfg(4), "utf8").toString("base64"),
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/repos/acme/pinned/contents/.factory.json")) {
        explicitConfigReads += 1;
        return new Response(
          JSON.stringify({
            encoding: "base64",
            content: Buffer.from(
              baseCfg(explicitConfigReads === 1 ? 3 : 7),
              "utf8",
            ).toString("base64"),
          }),
          { status: 200 },
        );
      }
      if (target.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.variables?.repo === "pinned") {
          return new Response("issues unavailable", { status: 422 });
        }
        return new Response(
          JSON.stringify({ data: { repository: { issues: { nodes: [] } } } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const c1 = await daemon.runCycle();
  assert.equal(orgCalls, 1);
  assert.equal(c1.status.summary.repoCount, 1);
  assert.equal(c1.status.repositories[0]?.maxConcurrent, 4);
  assert.equal(
    c1.repoConventions.find((c) => c.repository === "acme/pinned")
      ?.conwipHighWater,
    3,
  );
  assert.ok(
    c1.errors.some((e) =>
      e.message.includes("agent-ready issues fetch failed"),
    ),
  );

  orgDown = false;
  const c2 = await daemon.runCycle();
  assert.equal(orgCalls, 2);
  assert.deepEqual(
    c2.status.repositories.map((r) => r.repository),
    ["acme/alpha", "acme/pinned", "acme/pruned"],
  );

  alphaConfigBroken = true;
  prunedArchived = true;
  const c3 = await daemon.runCycle();
  assert.equal(orgCalls, 3);
  assert.deepEqual(
    c3.status.repositories.map((r) => r.repository),
    ["acme/alpha", "acme/pinned"],
  );
  const pinnedRepo = c3.status.repositories.find(
    (r) => r.repository === "acme/pinned",
  );
  assert.equal(pinnedRepo?.maxConcurrent, 4);
  assert.equal(
    c3.repoConventions.find((c) => c.repository === "acme/pinned")
      ?.conwipHighWater,
    7,
  );
  assert.ok(c3.errors.some((e) => e.repository === "acme/alpha"));
  daemon.stop();
});

test("createMonitorDaemon fetches repo snapshots with bounded concurrency (default 4) and preserves deterministic repo order", async () => {
  const repos = Array.from({ length: 8 }, (_, idx) => ({
    owner: "acme",
    repo: `svc-${idx + 1}`,
  }));
  let inFlight = 0;
  let maxInFlight = 0;

  const daemon = createMonitorDaemon({
    repos,
    token: null,
    enableLiveTelemetry: false,
    fetchRepo: async (target, observedAt) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      return {
        owner: target.owner,
        repo: target.repo,
        observedAt,
        prs: [],
      };
    },
  });

  const cyclePromise = daemon.runCycle();
  assert.equal(
    daemon.getState().collector.cycleCount,
    0,
    "cycleCount must remain 0 while cycle #1 is still in flight",
  );
  const state = await cyclePromise;
  assert.equal(state.collector.cycleCount, 1);
  assert.ok(
    maxInFlight > 1 && maxInFlight <= 4,
    `expected bounded concurrency in (1..4], observed peak ${maxInFlight}`,
  );
  assert.deepEqual(
    state.snapshots.map((s) => `${s.owner}/${s.repo}`),
    repos.map((r) => `${r.owner}/${r.repo}`),
  );
  daemon.stop();
});

test("fetchRepoSnapshot paginates GraphQL open agent-ready issues across multiple pages and caps at 5 pages", async () => {
  /** @param {number} readyCount @param {number} nonReadyCount */
  const makeNodes = (readyCount, nonReadyCount) => [
    ...Array.from({ length: readyCount }, (_, i) => ({
      number: i + 1,
      issueFieldValues: {
        nodes: [{ name: "agent-ready", field: { name: "Work status" } }],
      },
    })),
    ...Array.from({ length: nonReadyCount }, (_, i) => ({
      number: 1000 + i,
      issueFieldValues: {
        nodes: [{ name: "backlog", field: { name: "Work status" } }],
      },
    })),
  ];

  /** @type {(string | null)[]} */
  const seenCursors = [];
  const multiPageClient = createGitHubEtagClient({
    token: "ghs_paginated_issues_token",
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.endsWith("/pulls?state=open&per_page=50")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const cursor = body.variables?.endCursor ?? null;
        seenCursors.push(cursor);
        assert.match(String(body.query), /\$endCursor:\s*String/u);
        assert.match(String(body.query), /pageInfo\s*\{/u);
        if (cursor === null) {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: true, endCursor: "cursor-p2" },
                    nodes: makeNodes(23, 77),
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        if (cursor === "cursor-p2") {
          return new Response(
            JSON.stringify({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: true, endCursor: "cursor-p3" },
                    nodes: makeNodes(35, 65),
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: "cursor-end" },
                  nodes: makeNodes(25, 10),
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const snap = await fetchRepoSnapshot(
    multiPageClient,
    { owner: "acme", repo: "large-backlog" },
    "2026-12-06T12:00:00Z",
  );
  assert.deepEqual(seenCursors, [null, "cursor-p2", "cursor-p3"]);
  assert.equal(snap.openReadyIssues, 83);

  let cappedPageCalls = 0;
  const cappedClient = createGitHubEtagClient({
    token: "ghs_capped_issues_token",
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/pulls?state=open&per_page=50")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        cappedPageCalls += 1;
        return new Response(
          JSON.stringify({
            data: {
              repository: {
                issues: {
                  pageInfo: {
                    hasNextPage: true,
                    endCursor: `cursor-${cappedPageCalls + 1}`,
                  },
                  nodes: makeNodes(10, 90),
                },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const cappedSnap = await fetchRepoSnapshot(
    cappedClient,
    { owner: "acme", repo: "huge-backlog" },
    "2026-12-06T12:00:00Z",
  );
  assert.equal(cappedPageCalls, 5);
  assert.equal(cappedSnap.openReadyIssues, 50);
});

test("GitHubEtagClient separates REST and GraphQL rate-limit pools and resets peak utilization on hourly window rollover", async () => {
  let now = Date.parse("2026-12-06T11:30:00Z");
  const window1ResetSec = Math.floor(Date.parse("2026-12-06T12:00:00Z") / 1000);
  const window2ResetSec = Math.floor(Date.parse("2026-12-06T13:00:00Z") / 1000);
  let restStep = 0;
  let gqlStep = 0;

  const client = createGitHubEtagClient({
    token: "ghs_rate_pool_token",
    nowMs: () => now,
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.endsWith("/graphql")) {
        gqlStep += 1;
        if (gqlStep === 1) {
          return new Response(JSON.stringify({ data: { ok: true } }), {
            status: 200,
            headers: {
              "x-ratelimit-resource": "graphql",
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "1935",
              "x-ratelimit-reset": String(window1ResetSec),
            },
          });
        }
        return new Response(JSON.stringify({ data: { ok: true } }), {
          status: 200,
          headers: {
            "x-ratelimit-resource": "graphql",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4660",
            "x-ratelimit-reset": String(window2ResetSec),
          },
        });
      }
      restStep += 1;
      if (restStep === 1) {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: {
            "x-ratelimit-resource": "core",
            "x-ratelimit-limit": "15000",
            "x-ratelimit-remaining": "14715",
            "x-ratelimit-reset": String(window1ResetSec),
          },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: {
          "x-ratelimit-resource": "core",
          "x-ratelimit-limit": "15000",
          "x-ratelimit-remaining": "14715",
          "x-ratelimit-reset": String(window2ResetSec),
        },
      });
    },
  });

  await client.getJson("/repos/acme/app/pulls?state=open");
  const restOnly = client.getBudgetState();
  assert.equal(restOnly.limit, 15000);
  assert.equal(restOnly.remaining, 14715);
  assert.equal(restOnly.peakUtilizationRatio, 0.019);

  await client.postGraphql("query { viewer { login } }", {});
  const duringBurst = client.getBudgetState();
  assert.equal(duringBurst.peakUtilizationRatio, 0.613);
  assert.equal(duringBurst.limit, 5000);
  assert.equal(duringBurst.remaining, 1935);
  assert.equal(duringBurst.resetAtIso, "2026-12-06T12:00:00.000Z");

  now = Date.parse("2026-12-06T12:05:00Z");
  await client.getJson("/repos/acme/app/pulls?state=open&page=2");
  const afterRestRolloverOnly = client.getBudgetState();
  assert.equal(afterRestRolloverOnly.peakUtilizationRatio, 0.019);
  assert.equal(afterRestRolloverOnly.limit, 15000);
  assert.equal(afterRestRolloverOnly.remaining, 14715);

  await client.postGraphql("query { viewer { login } }", {});
  const afterBothRollover = client.getBudgetState();
  assert.equal(afterBothRollover.peakUtilizationRatio, 0.068);
  assert.equal(afterBothRollover.limit, 5000);
  assert.equal(afterBothRollover.remaining, 4660);
  assert.equal(afterBothRollover.resetAtIso, "2026-12-06T13:00:00.000Z");
});

test("createMonitorDaemon computes live mainRedDurationMs from existing workflow runs without extra API calls", async () => {
  const observedAt = "2026-12-06T12:00:00Z";
  let actionsRunsCalls = 0;

  const daemon = createMonitorDaemon({
    repos: [{ owner: "acme", repo: "app", defaultBranch: "main" }],
    token: "ghs_main_red_token",
    nowMs: () => Date.parse(observedAt),
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes("/actions/runs?")) {
        actionsRunsCalls += 1;
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 8001,
                path: ".github/workflows/pr-require-checks.yml",
                head_branch: "main",
                event: "push",
                status: "completed",
                conclusion: "failure",
                run_started_at: "2026-12-06T10:00:00Z",
                updated_at: "2026-12-06T10:01:00Z",
              },
              {
                id: 8002,
                path: ".github/workflows/pr-require-checks.yml",
                head_branch: "main",
                event: "push",
                status: "completed",
                conclusion: "success",
                run_started_at: "2026-12-06T10:10:00Z",
                updated_at: "2026-12-06T10:11:00Z",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (target.includes("/actions/artifacts?")) {
        return new Response(JSON.stringify({ artifacts: [] }), { status: 200 });
      }
      if (target.endsWith("/graphql")) {
        return new Response(
          JSON.stringify({ data: { repository: { issues: { nodes: [] } } } }),
          { status: 200 },
        );
      }
      if (target.includes("/contents/.factory.json")) {
        return new Response("not found", { status: 404 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    },
  });

  const state = await daemon.runCycle();
  assert.equal(actionsRunsCalls, 1);
  assert.equal(state.mainRedDurationMs, 600_000);
  daemon.stop();
});
