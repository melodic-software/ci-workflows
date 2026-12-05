import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  buildFactorySpanAttributes,
  buildOtlpSpanRecord,
  computeKpiRollup,
  deriveTraceContext,
} from "@melodic-software/factory-core";
import { runCli } from "./cli.ts";

const SHA = "e".repeat(40);

test("factory-monitor CLI executes status, bottlenecks, trace, worktree-audit, and serve --once in --json and --pretty", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "factory-monitor-cli-"));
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
      entityKind: "pr",
      entityId: 12,
      stage: "pr-pipeline",
      runId: 300,
      runAttempt: 1,
    });
    const telemetryPath = path.join(dir, "telemetry.jsonl");
    const span = buildOtlpSpanRecord({
      traceId: root.traceId,
      spanId: root.spanId,
      name: "factory.pr-pipeline",
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000002000000000",
      status: "ok",
      attributes: buildFactorySpanAttributes({
        pipelineName: "factory-pr-pipeline",
        taskName: "code-review",
        runId: 300,
        taskResult: "success",
        stage: "pr-pipeline",
        entityKind: "pr",
        entityId: 12,
      }),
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
    assert.equal(JSON.parse(statusJson.stdout).kind, "status");

    const statusPretty = await runCli([
      "status",
      "--snapshot",
      snapshotPath,
      "--pretty",
    ]);
    assert.match(statusPretty.stdout, /Multi-Repo Factory Status/u);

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
      JSON.parse(bottlenecksJson.stdout).kpiRollup.e2eLeadTime.p50Ms,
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
    assert.equal(JSON.parse(traceJson.stdout).traces.length, 1);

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
    assert.equal(JSON.parse(wtJson.stdout).readOnly, true);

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
      JSON.parse(serveOnce.stdout).url,
      /^http:\/\/127\.0\.0\.1:\d+$/u,
    );

    const liveBottlenecks = await runCli(
      ["bottlenecks", "--repo", "org/app", "--json"],
      {
        token: null,
        fetchImpl: async (url) => {
          const target = String(url);
          if (target.endsWith("/pulls?state=open&per_page=50")) {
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
    const livePayload = JSON.parse(liveBottlenecks.stdout);
    assert.equal(
      livePayload.bottlenecks.some(
        (/** @type {{ category: string }} */ b) => b.category === "pr-blocker",
      ),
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
    const dashMeta = JSON.parse(dashFile.stdout);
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
    assert.match(dashSingleSpan.stdout, /factory\.pr-pipeline/u);
    assert.match(dashSingleSpan.stdout, /1 spans/u);

    const dashLiveRepoWithTelemetry = await runCli(
      ["dashboard", "--repo", "org/app", "--telemetry", telemetryPath],
      {
        token: null,
        fetchImpl: async (url) => {
          const target = String(url);
          if (target.endsWith("/pulls?state=open&per_page=50")) {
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
      const serveInfo = JSON.parse(dashServe.stdout);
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
