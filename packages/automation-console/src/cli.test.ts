import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";

import { runCli } from "./cli.ts";
import { VERSION } from "./cli-args.ts";
import {
  buildAutomationSpanAttributes,
  buildOtlpSpanRecord,
  deriveTraceContext,
} from "./shared/contracts/index.ts";
import { computeKpiRollup } from "./shared/kpi-rollup.ts";

const SHA = "e".repeat(40);

test("automation-console CLI executes status, bottlenecks, trace, worktree-audit, and serve --once in --json and --pretty", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "automation-console-cli-"));
  try {
    const snapshotPath = path.join(dir, "snapshot.json");
    writeFileSync(
      snapshotPath,
      JSON.stringify([
        {
          owner: "org",
          repo: "demo",
          observedAt: "2026-12-03T12:00:00Z",
          prs: [
            {
              number: 12,
              headSha: SHA,
              baseRef: "main",
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              reviewDecision: "APPROVED",
              checks: [
                {
                  name: "CI Status",
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                },
              ],
              reviewThreads: [],
              priorCommitRollups: ["SUCCESS"],
            },
          ],
        },
      ]),
    );

    const root = deriveTraceContext({
      stage: "pr-pipeline",
      runId: "300",
      runAttempt: 1,
    });
    const telemetryPath = path.join(dir, "telemetry.jsonl");
    const span = buildOtlpSpanRecord({
      traceparent: root.traceparent,
      spanName: "automation.pr-pipeline",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000002000000000",
      statusCode: "OK",
      attributes: {
        ...buildAutomationSpanAttributes({
          capability: "pull-request-review",
          stage: "pr-pipeline",
          harness: "claude-code",
          provider: "anthropic",
          workType: "review",
          capabilityTier: "balanced",
          routingEnforcement: "catalog-enforced",
          stopReason: "completed",
          status: "pass",
          runId: "300",
          model: "claude-sonnet-4-6",
          turnsUsed: 1,
          durationMs: 2000,
          inputTokens: 100,
          outputTokens: 20,
        }),
        "automation.entity.kind": "pr",
        "automation.entity.id": "12",
      },
    });
    writeFileSync(
      telemetryPath,
      `${JSON.stringify(span)}\n${JSON.stringify({ kind: "e2e-lead-time", leadTimeMs: 600_000 })}\n`,
    );

    const statusJson = await runCli([
      "status",
      "--snapshot",
      snapshotPath,
      "--json",
    ]);
    assert.equal(statusJson.exitCode, 0);
    assert.equal(
      (JSON.parse(statusJson.stdout) as { readonly kind: string }).kind,
      "status",
    );

    const statusPretty = await runCli([
      "status",
      "--snapshot",
      snapshotPath,
      "--pretty",
    ]);
    assert.match(statusPretty.stdout, /Repository status/u);

    const bottlenecksJson = await runCli([
      "bottlenecks",
      "--snapshot",
      snapshotPath,
      "--telemetry",
      telemetryPath,
      "--json",
    ]);
    assert.equal(bottlenecksJson.exitCode, 0);
    assert.equal(
      (
        JSON.parse(bottlenecksJson.stdout) as {
          readonly kpiRollup: {
            readonly e2eLeadTime: { readonly p50Ms: number | null };
          };
        }
      ).kpiRollup.e2eLeadTime.p50Ms,
      600_000,
    );

    const traceJson = await runCli([
      "trace",
      "--telemetry",
      telemetryPath,
      "--pr",
      "12",
      "--json",
    ]);
    assert.equal(traceJson.exitCode, 0);
    assert.equal(
      (JSON.parse(traceJson.stdout) as { readonly traces: readonly unknown[] })
        .traces.length,
      1,
    );

    const repoDir = path.join(dir, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "config",
      "user.email",
      "test@example.invalid",
    ]);
    execFileSync("git", ["-C", repoDir, "config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(repoDir, "a.txt"), "ok\n");
    execFileSync("git", ["-C", repoDir, "add", "a.txt"]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

    const wtJson = await runCli([
      "worktree-audit",
      "--repo-dir",
      repoDir,
      "--json",
    ]);
    assert.equal(wtJson.exitCode, 0);
    assert.equal(
      (JSON.parse(wtJson.stdout) as { readonly readOnly: boolean }).readOnly,
      true,
    );

    const serveOnce = await runCli([
      "serve",
      "--once",
      "--repo-dir",
      repoDir,
      "--telemetry",
      telemetryPath,
      "--json",
    ]);
    assert.equal(serveOnce.exitCode, 0);
    assert.match(
      (JSON.parse(serveOnce.stdout) as { readonly url: string }).url,
      /^http:\/\/127\.0\.0\.1:\d+$/u,
    );

    const liveBottlenecks = await runCli(
      ["bottlenecks", "--repo", "org/app", "--json"],
      {
        token: null,
        fetchImpl: async (url) => {
          const target = String(url);
          if (
            target.endsWith(
              "/pulls?state=open&sort=updated&direction=desc&per_page=50",
            )
          ) {
            return new Response(
              JSON.stringify([
                {
                  number: 77,
                  head: { sha: SHA },
                  base: { ref: "main" },
                  draft: false,
                },
              ]),
              { status: 200 },
            );
          }
          if (target.endsWith("/pulls/77")) {
            return new Response(
              JSON.stringify({ number: 77, mergeable: true }),
              { status: 200 },
            );
          }
          if (target.endsWith("/pulls/77/reviews?per_page=100")) {
            return new Response(JSON.stringify([]), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              check_runs: [
                {
                  name: "CI Status",
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(liveBottlenecks.exitCode, 0);
    const livePayload = JSON.parse(liveBottlenecks.stdout) as {
      readonly bottlenecks: readonly { readonly category: string }[];
    };
    assert.equal(
      livePayload.bottlenecks.some((b) => b.category === "pr-blocker"),
      true,
    );

    const outHtmlPath = path.join(dir, "out", "dashboard.html");
    const dashFile = await runCli([
      "dashboard",
      "--snapshot",
      snapshotPath,
      "--telemetry",
      telemetryPath,
      "--output",
      outHtmlPath,
      "--json",
    ]);
    assert.equal(dashFile.exitCode, 0);
    const dashMeta = JSON.parse(dashFile.stdout) as {
      readonly kind: string;
      readonly stageCount: number;
    };
    assert.equal(dashMeta.kind, "dashboard");
    assert.equal(dashMeta.stageCount, 7);
    const writtenHtml = readFileSync(outHtmlPath, "utf8");
    assert.match(writtenHtml, /^<!doctype html>/u);
    assert.match(writtenHtml, /data-stage="intake"/u);
    assert.match(writtenHtml, /data-stage="sweep"/u);
    assert.match(writtenHtml, /10\.0m \/ 10\.0m/u);
    assert.doesNotMatch(writtenHtml, /<script\b/iu);
    assert.doesNotMatch(writtenHtml, /\u2014/u);

    const rollupPath = path.join(dir, "rollup.json");
    writeFileSync(
      rollupPath,
      JSON.stringify(
        computeKpiRollup([{ kind: "e2e-lead-time", leadTimeMs: 420_000 }], {
          generatedAt: "2026-12-05T15:00:00Z",
        }),
      ),
    );
    const dashStdout = await runCli(["dashboard", "--input", rollupPath]);
    assert.equal(dashStdout.exitCode, 0);
    assert.match(dashStdout.stdout, /^<!doctype html>/u);
    assert.match(dashStdout.stdout, /7\.0m \/ 7\.0m/u);

    const singleEventPath = path.join(dir, "single-event.jsonl");
    writeFileSync(
      singleEventPath,
      `${JSON.stringify({ kind: "e2e-lead-time", leadTimeMs: 900_000 })}\n`,
    );
    const dashSingleEvent = await runCli([
      "dashboard",
      "--input",
      singleEventPath,
    ]);
    assert.equal(dashSingleEvent.exitCode, 0);
    assert.match(dashSingleEvent.stdout, /15\.0m \/ 15\.0m/u);

    const singleSpanPath = path.join(dir, "single-span.jsonl");
    writeFileSync(singleSpanPath, `${JSON.stringify(span)}\n`);
    const dashSingleSpan = await runCli([
      "dashboard",
      "--input",
      singleSpanPath,
    ]);
    assert.equal(dashSingleSpan.exitCode, 0);
    assert.match(dashSingleSpan.stdout, /automation\.pr-pipeline/u);
    assert.match(dashSingleSpan.stdout, /1 spans/u);

    const dashLiveRepoWithTelemetry = await runCli(
      ["dashboard", "--repo", "org/app", "--telemetry", telemetryPath],
      {
        observedAt: "2026-12-05T14:30:00.000Z",
        token: null,
        fetchImpl: async (url) => {
          const target = String(url);
          if (
            target.endsWith(
              "/pulls?state=open&sort=updated&direction=desc&per_page=50",
            )
          ) {
            return new Response(
              JSON.stringify([
                {
                  number: 77,
                  head: { sha: SHA },
                  base: { ref: "main" },
                  draft: false,
                },
              ]),
              { status: 200 },
            );
          }
          if (target.endsWith("/pulls/77")) {
            return new Response(
              JSON.stringify({ number: 77, mergeable: true }),
              { status: 200 },
            );
          }
          if (target.endsWith("/pulls/77/reviews?per_page=100")) {
            return new Response(JSON.stringify([]), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              check_runs: [
                {
                  name: "CI Status",
                  status: "completed",
                  conclusion: "failure",
                },
              ],
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(dashLiveRepoWithTelemetry.exitCode, 0);
    assert.match(dashLiveRepoWithTelemetry.stdout, /org\/app/u);
    assert.match(dashLiveRepoWithTelemetry.stdout, /PR #77 blocked/u);
    assert.match(dashLiveRepoWithTelemetry.stdout, /10\.0m \/ 10\.0m/u);
    assert.match(
      dashLiveRepoWithTelemetry.stdout,
      /Observed: 2026-12-05T14:30:00\.000Z/u,
    );

    const dashServe = await runCli([
      "dashboard",
      "--input",
      rollupPath,
      "--serve",
      "--bind",
      "127.0.0.1",
      "--port",
      "0",
      "--json",
    ]);
    try {
      assert.equal(dashServe.exitCode, 0);
      const serveInfo = JSON.parse(dashServe.stdout) as {
        readonly kind: string;
        readonly url: string;
      };
      assert.equal(serveInfo.kind, "dashboard-serve");
      assert.match(serveInfo.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
      const res = await fetch(`${serveInfo.url}/`);
      assert.equal(res.status, 200);
      assert.match(
        res.headers.get("content-security-policy") ?? "",
        /default-src 'none'/u,
      );
      const servedHtml = await res.text();
      assert.match(servedHtml, /7\.0m \/ 7\.0m/u);
    } finally {
      await dashServe.close?.();
    }

    await assert.rejects(
      () =>
        runCli([
          "dashboard",
          "--input",
          rollupPath,
          "--serve",
          "--bind",
          "0.0.0.0",
          "--port",
          "0",
          "--once",
        ]),
      RangeError,
    );

    await assert.rejects(
      () => runCli(["dashboard", "--input", rollupPath, "--theme", "sepia"]),
      RangeError,
    );

    for (const badPort of ["abc", "70000", "-1", "8775x"]) {
      await assert.rejects(
        () =>
          runCli([
            "dashboard",
            "--input",
            rollupPath,
            "--serve",
            "--bind",
            "127.0.0.1",
            `--port=${badPort}`,
            "--once",
          ]),
        RangeError,
      );
    }

    await assert.rejects(
      () => runCli(["dashboard", "--input", path.join(dir, "missing.json")]),
      /input file not found/u,
    );

    const badArrayPath = path.join(dir, "bad-array.json");
    writeFileSync(badArrayPath, JSON.stringify([1, 2, 3]));
    await assert.rejects(
      () => runCli(["dashboard", "--input", badArrayPath]),
      /unsupported JSON array/u,
    );

    const poisonedInputPath = path.join(dir, "poisoned-snapshot.json");
    writeFileSync(
      poisonedInputPath,
      JSON.stringify({
        status: {
          schemaVersion: 1,
          observedAt: "2026-12-05T15:00:00Z",
          summary: {
            repoCount: "<script>alert(1)</script>",
            totalPrs: "<img src=x onerror=alert(2)>",
            readyPrs: 0,
            waitingPrs: 0,
            blockedPrs: 0,
            ciRegressions: "<svg onload=alert(3)>",
            ownerGatePendingPrs: 0,
          },
          repositories: [
            {
              repository: "org/app",
              observedAt: "2026-12-05T15:00:00Z",
              prCount: "<script>alert(4)</script>",
              readyCount: 0,
              waitingCount: 0,
              blockedCount: 0,
              frontierPr: "<script>alert(5)</script>",
              ciRegressions: [],
              ownerGatePendingPrs: [],
              openReadyIssues: "<img src=x onerror=alert(6)>",
              activeWipSlots: 0,
              maxConcurrent: 4,
              verdicts: [],
            },
          ],
        },
      }),
    );
    const dashPoisoned = await runCli([
      "dashboard",
      "--input",
      poisonedInputPath,
    ]);
    assert.equal(dashPoisoned.exitCode, 0);
    assert.doesNotMatch(dashPoisoned.stdout, /<script\b/iu);
    assert.doesNotMatch(dashPoisoned.stdout, /<img src=x/iu);
    assert.doesNotMatch(dashPoisoned.stdout, /<svg onload=/iu);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automation-console dashboard --serve --org continuously refreshes live state across /, /trends.html, /api/state, and /healthz", async () => {
  let prPullCount = 0;
  const automationConfig = JSON.stringify({
    schemaVersion: 1,
    stages: {
      "work-triage": { enabled: true },
      "work-implementation": { enabled: true },
      "code-review": { enabled: true },
    },
    workAdmission: { enabled: true, lowWater: 2, highWater: 6 },
  });

  const liveServe = await runCli(
    [
      "dashboard",
      "--serve",
      "--org",
      "acme",
      "--interval",
      "1",
      "--port",
      "0",
      "--json",
    ],
    {
      token: null,
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.includes("/orgs/acme/repos")) {
          return new Response(
            JSON.stringify([
              {
                name: "live-app",
                owner: { login: "acme" },
                archived: false,
                default_branch: "main",
              },
            ]),
            {
              status: 200,
              headers: {
                etag: '"org-live"',
                "x-ratelimit-limit": "5000",
                "x-ratelimit-remaining": "4950",
              },
            },
          );
        }
        if (target.endsWith("/repos/acme/live-app/contents/automation.json")) {
          return new Response(
            JSON.stringify({
              encoding: "base64",
              content: Buffer.from(automationConfig, "utf8").toString("base64"),
            }),
            { status: 200, headers: { etag: '"cfg-live"' } },
          );
        }
        if (
          target.endsWith(
            "/pulls?state=open&sort=updated&direction=desc&per_page=50",
          )
        ) {
          prPullCount += 1;
          const prs =
            prPullCount === 1
              ? [
                  {
                    number: 1,
                    created_at: new Date().toISOString(),
                    head: { sha: SHA },
                    base: { ref: "main" },
                    draft: false,
                  },
                ]
              : [
                  {
                    number: 1,
                    created_at: new Date().toISOString(),
                    head: { sha: SHA },
                    base: { ref: "main" },
                    draft: false,
                  },
                  {
                    number: 2,
                    created_at: new Date().toISOString(),
                    head: { sha: SHA },
                    base: { ref: "main" },
                    draft: false,
                  },
                ];
          return new Response(JSON.stringify(prs), {
            status: 200,
            headers: {
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "4940",
            },
          });
        }
        if (/\/pulls\/\d+$/u.test(target)) {
          return new Response(JSON.stringify({ mergeable: true }), {
            status: 200,
          });
        }
        if (/\/pulls\/\d+\/reviews/u.test(target)) {
          return new Response(
            JSON.stringify([{ user: { login: "rev" }, state: "APPROVED" }]),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            check_runs: [
              {
                name: "CI Status",
                status: "completed",
                conclusion: "success",
              },
            ],
          }),
          { status: 200 },
        );
      },
    },
  );

  try {
    assert.equal(liveServe.exitCode, 0);
    const meta = JSON.parse(liveServe.stdout) as {
      readonly kind: string;
      readonly live: boolean;
      readonly org: string;
      readonly pollIntervalMs: number;
      readonly url: string;
    };
    assert.equal(meta.kind, "dashboard-serve");
    assert.equal(meta.live, true);
    assert.equal(meta.org, "acme");
    assert.equal(meta.pollIntervalMs, 1000);

    interface ApiStatePayload {
      readonly snapshot: {
        readonly collector?: { readonly cycleCount?: number };
        readonly status: { readonly summary: { readonly totalPrs: number } };
        readonly history: readonly unknown[];
      };
      readonly repoConventions: readonly {
        readonly repository: string;
        readonly conwipHighWater: number | null;
      }[];
    }

    let state1 = (await (
      await fetch(`${meta.url}/api/state`)
    ).json()) as ApiStatePayload;
    for (let i = 0; i < 40; i += 1) {
      if ((state1.snapshot.collector?.cycleCount ?? 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 25));
      state1 = (await (
        await fetch(`${meta.url}/api/state`)
      ).json()) as ApiStatePayload;
    }
    assert.equal(state1.snapshot.status.summary.totalPrs, 1);
    assert.equal(state1.repoConventions[0]?.repository, "acme/live-app");
    assert.equal(state1.repoConventions[0]?.conwipHighWater, 6);

    const health1 = (await (await fetch(`${meta.url}/healthz`)).json()) as {
      readonly ok: boolean;
      readonly initializing: boolean;
      readonly collector: { readonly cycleCount?: number };
    };
    assert.equal(health1.ok, true);
    assert.equal(health1.initializing, false);
    assert.ok((health1.collector.cycleCount ?? 0) >= 1);

    const trendsRes = await fetch(`${meta.url}/trends.html`);
    assert.equal(trendsRes.status, 200);
    const trendsHtml = await trendsRes.text();
    assert.doesNotMatch(trendsHtml, /http-equiv="refresh"/u);
    assert.match(trendsHtml, /acme\/live-app/u);

    let state2 = state1;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      state2 = (await (
        await fetch(`${meta.url}/api/state`)
      ).json()) as ApiStatePayload;
      if (state2.snapshot.status.summary.totalPrs === 2) break;
    }
    assert.equal(state2.snapshot.status.summary.totalPrs, 2);
    assert.ok((state2.snapshot.collector?.cycleCount ?? 0) >= 2);
    assert.ok(state2.snapshot.history.length >= 2);

    const refreshedHtml = await (await fetch(`${meta.url}/`)).text();
    assert.match(refreshedHtml, /2 PRs/u);
  } finally {
    await liveServe.close?.();
  }
});

test("bin/automation-console.mjs runs 100% standalone without node_modules", () => {
  const dir = mkdtempSync(
    path.join(os.tmpdir(), "automation-console-zero-install-"),
  );
  try {
    const pkgRoot = path.resolve(import.meta.dirname, "..");
    const consoleDest = path.join(dir, "automation-console");

    for (const rel of ["package.json", "bin", "src", "schemas"]) {
      cpSync(path.join(pkgRoot, rel), path.join(consoleDest, rel), {
        recursive: true,
      });
    }

    const binPath = path.join(consoleDest, "bin", "automation-console.mjs");
    const versionOut = execFileSync(process.execPath, [binPath, "--version"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(versionOut.trim(), VERSION);

    const snapshotPath = path.join(dir, "snapshot.json");
    writeFileSync(
      snapshotPath,
      JSON.stringify([
        {
          owner: "org",
          repo: "standalone",
          observedAt: "2026-12-16T00:00:00Z",
          prs: [],
        },
      ]),
    );
    const statusOut = execFileSync(
      process.execPath,
      [binPath, "status", "--snapshot", snapshotPath, "--json"],
      { cwd: dir, encoding: "utf8" },
    );
    const statusPayload = JSON.parse(statusOut) as {
      readonly kind: string;
      readonly summary: { readonly repoCount: number };
    };
    assert.equal(statusPayload.kind, "status");
    assert.equal(statusPayload.summary.repoCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automation-console dashboard --serve --repos-root serves live local worktree audit on / and /api/state", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "automation-console-cli-wt-"));
  try {
    const repoDir = path.join(dir, "github.com", "acme", "local-svc");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "config",
      "user.email",
      "test@example.invalid",
    ]);
    execFileSync("git", ["-C", repoDir, "config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(repoDir, "README.md"), "# local\n");
    execFileSync("git", ["-C", repoDir, "add", "README.md"]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
    writeFileSync(path.join(repoDir, "dirty.txt"), "uncommitted\n");

    const serveRes = await runCli(
      [
        "dashboard",
        "--serve",
        "--repo",
        "acme/local-svc",
        "--repos-root",
        dir,
        "--port",
        "0",
        "--json",
      ],
      {
        token: null,
        fetchImpl: async () =>
          new Response(JSON.stringify([]), { status: 200 }),
      },
    );
    try {
      assert.equal(serveRes.exitCode, 0);
      const meta = JSON.parse(serveRes.stdout) as { readonly url: string };
      interface WorktreeState {
        readonly snapshot: {
          readonly collector?: { readonly cycleCount?: number };
          readonly worktrees: {
            readonly totalWorktrees: number;
            readonly dirtyCount: number;
          };
        };
      }
      let apiState = (await (
        await fetch(`${meta.url}/api/state`)
      ).json()) as WorktreeState;
      for (let i = 0; i < 40; i += 1) {
        if ((apiState.snapshot.collector?.cycleCount ?? 0) >= 1) break;
        await new Promise((r) => setTimeout(r, 25));
        apiState = (await (
          await fetch(`${meta.url}/api/state`)
        ).json()) as WorktreeState;
      }
      assert.equal(apiState.snapshot.worktrees.totalWorktrees, 1);
      assert.equal(apiState.snapshot.worktrees.dirtyCount, 1);

      const html = await (await fetch(`${meta.url}/`)).text();
      assert.match(html, /Total: 1/u);
      assert.match(html, /Dirty: 1/u);
    } finally {
      await serveRes.close?.();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automation-console dashboard --serve binds HTTP instantly while cycle #1 runs in background, while --once awaits cycle #1", async () => {
  let releaseCycle1: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseCycle1 = () => resolve();
  });

  const startedAt = Date.now();
  const liveServe = await runCli(
    [
      "dashboard",
      "--serve",
      "--repo",
      "acme/slow-repo",
      "--port",
      "0",
      "--json",
    ],
    {
      token: null,
      fetchImpl: async () => {
        await gate;
        return new Response(JSON.stringify([]), { status: 200 });
      },
    },
  );
  const bindElapsedMs = Date.now() - startedAt;

  try {
    assert.equal(liveServe.exitCode, 0);
    assert.ok(
      bindElapsedMs < 500,
      `expected instant HTTP bind before cycle #1 finished (took ${bindElapsedMs}ms)`,
    );
    const meta = JSON.parse(liveServe.stdout) as {
      readonly kind: string;
      readonly live: boolean;
      readonly initializing: boolean;
      readonly cycleCount: number;
      readonly url: string;
    };
    assert.equal(meta.kind, "dashboard-serve");
    assert.equal(meta.live, true);
    assert.equal(meta.initializing, true);
    assert.equal(meta.cycleCount, 0);

    interface HealthPayload {
      readonly ok: boolean;
      readonly initializing: boolean;
      readonly cycleCount: number;
      readonly repoCount: number;
      readonly collector: { readonly cycleCount: number };
    }
    const healthInit = (await (
      await fetch(`${meta.url}/healthz`)
    ).json()) as HealthPayload;
    assert.equal(healthInit.ok, true);
    assert.equal(healthInit.initializing, true);
    assert.equal(healthInit.cycleCount, 0);
    assert.equal(healthInit.collector.cycleCount, 0);

    const htmlInit = await (await fetch(`${meta.url}/`)).text();
    assert.match(htmlInit, /Initializing cycle #1\.\.\./u);

    releaseCycle1();

    let healthReady = healthInit;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      healthReady = (await (
        await fetch(`${meta.url}/healthz`)
      ).json()) as HealthPayload;
      if (healthReady.cycleCount >= 1) break;
    }
    assert.equal(healthReady.ok, true);
    assert.equal(healthReady.initializing, false);
    assert.equal(healthReady.cycleCount, 1);
    assert.equal(healthReady.repoCount, 1);
  } finally {
    releaseCycle1();
    await liveServe.close?.();
  }

  const onceServe = await runCli(
    [
      "dashboard",
      "--serve",
      "--once",
      "--repo",
      "acme/once-repo",
      "--port",
      "0",
      "--json",
    ],
    {
      token: null,
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, 20));
        return new Response(JSON.stringify([]), { status: 200 });
      },
    },
  );
  assert.equal(onceServe.exitCode, 0);
  const onceMeta = JSON.parse(onceServe.stdout) as {
    readonly initializing: boolean;
    readonly cycleCount: number;
    readonly repoCount: number;
  };
  assert.equal(onceMeta.initializing, false);
  assert.equal(onceMeta.cycleCount, 1);
  assert.equal(onceMeta.repoCount, 1);
});
