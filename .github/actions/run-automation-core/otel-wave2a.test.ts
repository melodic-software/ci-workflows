import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeCommandAsync } from "./cli.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");

test("emit-telemetry emits unique spanIds per (stage, legId) sharing traceId and never falls back to workItemRef.id = runId", async () => {
  const parentTraceparent =
    "00-0b699b050b699b050b699b050b699b05-6615a8616615a861-01";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "otel-wave2a-"));
  try {
    const emitLeg = async (
      stage: string,
      legId: string,
      extraPayload: Record<string, unknown> = {},
    ) => {
      const otelOutputFile = path.join(tmp, `${stage}-${legId}.jsonl`);
      const res = await executeCommandAsync({
        command: "emit-telemetry",
        workspaceDir: ROOT,
        stage,
        traceparent: parentTraceparent,
        payload: {
          stage,
          capability: stage,
          legId,
          partitionId: legId,
          runId: "50570376267",
          runAttempt: 1,
          repository: "melodic-software/claude-code-plugins",
          taskResult: "success",
          durationMs: 16000,
          costUsd: 0.1,
          otelOutputFile,
          ...extraPayload,
        },
      });
      return JSON.parse(res.outputs["result-json"] ?? "{}") as {
        trace: { traceId: string; spanId: string; traceparent: string };
        span: {
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId: string;
                      spanId: string;
                      parentSpanId?: string;
                      attributes: {
                        key: string;
                        value: { stringValue?: string; intValue?: string };
                      }[];
                    },
                  ];
                },
              ];
            },
          ];
        };
        lifecycleEvent: {
          traceparent: string;
          workItemRef?: { id: string; url: string };
          dispatchMetadata: Record<string, unknown>;
        };
      };
    };

    const codeP01 = await emitLeg("code-review", "p01-primary", {
      entityKind: "pr",
      entityId: "22639",
    });
    const codeP02 = await emitLeg("code-review", "p02-primary", {
      entityKind: "pr",
      entityId: "22639",
    });
    const secP01 = await emitLeg("security-review", "p01-primary", {
      entityKind: "pr",
      entityId: "22639",
    });
    const runOnly = await emitLeg("checks", "run-checks");

    const spans = [codeP01, codeP02, secP01].map(
      (r) => r.span.resourceSpans[0].scopeSpans[0].spans[0],
    );
    for (const s of spans) {
      assert.equal(s.traceId, "0b699b050b699b050b699b050b699b05");
      assert.equal(s.parentSpanId, "6615a8616615a861");
      assert.notEqual(s.spanId, "6615a8616615a861");
      const attrMap = Object.fromEntries(
        s.attributes.map((a) => [
          a.key,
          a.value.stringValue ?? a.value.intValue,
        ]),
      );
      assert.equal(attrMap["automation.entity.kind"], "pr");
      assert.equal(attrMap["automation.entity.id"], "22639");
      assert.equal(
        attrMap["automation.repository"],
        "melodic-software/claude-code-plugins",
      );
    }
    assert.equal(
      new Set(spans.map((s) => s.spanId)).size,
      3,
      "parallel lanes and partitions must never share a spanId",
    );
    assert.equal(codeP01.lifecycleEvent.workItemRef, undefined);
    assert.equal(codeP01.lifecycleEvent.dispatchMetadata.entityKind, "pr");
    assert.equal(codeP01.lifecycleEvent.dispatchMetadata.entityId, "22639");
    assert.equal(
      runOnly.lifecycleEvent.workItemRef,
      undefined,
      "run-only telemetry must never fabricate workItemRef.id = runId",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli.ts forwards entity-kind and entity-id from options-json into emit-telemetry", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cli-entity-"));
  try {
    const ghOut = path.join(tmp, "out.txt");
    const res = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, "cli.ts")],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_WORKSPACE: ROOT,
          GITHUB_OUTPUT: ghOut,
          GITHUB_RUN_ID: "50570376267",
          GITHUB_REPOSITORY: "melodic-software/claude-code-plugins",
          AUTOMATION_COMMAND: "emit-telemetry",
          AUTOMATION_STAGE: "security-review",
          AUTOMATION_WRITE_SUMMARY: "false",
          OPTIONS_JSON: JSON.stringify({
            "entity-kind": "pr",
            "entity-id": "22639",
          }),
          AUTOMATION_PAYLOAD_JSON: JSON.stringify({
            stage: "security-review",
            capability: "security-review",
            legId: "p01-primary",
            taskResult: "success",
            durationMs: 16000,
          }),
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const outText = fs.readFileSync(ghOut, "utf8");
    const match = /^result-json=(.+)$/mu.exec(outText);
    assert.ok(match?.[1], outText);
    const parsed = JSON.parse(match[1]);
    assert.equal(parsed.lifecycleEvent.dispatchMetadata.entityKind, "pr");
    assert.equal(parsed.lifecycleEvent.dispatchMetadata.entityId, "22639");
    assert.equal(parsed.lifecycleEvent.workItemRef, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli.ts exposes entity-kind and entity-id from options-json to a partition setupCommand", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cli-entity-env-"));
  try {
    const identity = ["-c", "user.name=test", "-c", "user.email=test@test"];
    for (const args of [
      ["init", "--quiet"],
      [
        ...identity,
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "--allow-empty",
        "--message=base",
      ],
    ]) {
      const git = spawnSync("git", ["-C", tmp, ...args], { encoding: "utf8" });
      assert.equal(git.status, 0, git.stderr);
    }
    const partitionSpecFile = path.join(tmp, "spec.json");
    fs.writeFileSync(
      partitionSpecFile,
      JSON.stringify({
        generationDigest: "0".repeat(64),
        partitionIndex: 0,
        partitionId: "p0",
        setupCommand:
          'printf "%s/%s" "$AUTOMATION_ENTITY_KIND" "$AUTOMATION_ENTITY_ID" > entity.txt',
        mutants: [],
      }),
    );
    const res = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, "cli.ts")],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_WORKSPACE: tmp,
          GITHUB_OUTPUT: path.join(tmp, "out.txt"),
          AUTOMATION_COMMAND: "execute-mutation-partition",
          AUTOMATION_WRITE_SUMMARY: "false",
          AUTOMATION_ENTITY_KIND: "",
          AUTOMATION_ENTITY_ID: "",
          OPTIONS_JSON: JSON.stringify({
            "entity-kind": "repo",
            "entity-id": "9",
          }),
          AUTOMATION_PAYLOAD_JSON: JSON.stringify({ partitionSpecFile }),
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(
      fs.readFileSync(path.join(tmp, "entity.txt"), "utf8"),
      "repo/9",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("_execute-agent.yml forwards entity-kind/entity-id and run-checks.yml emits duration via start-time-ms", () => {
  const executeYml = fs.readFileSync(
    path.join(ROOT, ".github/workflows/_execute-agent.yml"),
    "utf8",
  );
  assert.match(executeYml, /"entity-kind":/u);
  assert.match(executeYml, /"entity-id":/u);

  const runChecksYml = fs.readFileSync(
    path.join(ROOT, ".github/workflows/run-checks.yml"),
    "utf8",
  );
  const startMatches = runChecksYml.match(/"start-time-ms":/gu) ?? [];
  assert.equal(
    startMatches.length,
    2,
    "both run-checks and run-repo-code-checks must emit start-time-ms",
  );
});
