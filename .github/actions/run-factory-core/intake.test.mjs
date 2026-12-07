import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand } from "./cli.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-intake-"));
}

test("evaluate-intake-dedup and render-intake-comment round-trip body hash and suppress duplicates", () => {
  const dir = makeTempDir();
  try {
    const title = "Fix stale cache key";
    const body = "Repro steps for stale cache key.";
    const commentOut = path.join(dir, "triage-comment.md");

    const firstDedup = executeCommand({
      command: "evaluate-intake-dedup",
      workspaceDir: dir,
      payload: {
        title,
        body,
        workStatus: "",
        comments: [],
        trustedBots: ["github-actions", "melodic-automation-lanes"],
      },
    });
    assert.equal(firstDedup.outputs["already-triaged"], "false");
    assert.match(firstDedup.outputs["body-sha256"], /^[0-9a-f]{64}$/u);
    assert.equal(firstDedup.outputs["existing-comment-id"], "");

    const rendered = executeCommand({
      command: "render-intake-comment",
      workspaceDir: dir,
      payload: {
        issueType: "Bug",
        labelsApplied: ["bug", "priority: high"],
        needsHuman: false,
        conwipEligible: true,
        summary: "Clear single-cause bug \u2014 eligible for autonomous work.",
        bodySha256: firstDedup.outputs["body-sha256"],
        outputFile: commentOut,
      },
    });
    const commentBody = readFileSync(commentOut, "utf8");
    assert.equal(commentBody, rendered.outputs["comment-body"]);
    assert.equal(commentBody.includes("\u2014"), false);
    assert.match(commentBody, /<!-- factory-intake-triage -->/u);
    assert.match(commentBody, /^### Factory Intake: Bug \(triaged\)$/mu);

    const dedupFile = path.join(dir, "dedup.json");
    writeFileSync(
      dedupFile,
      JSON.stringify({
        title,
        body,
        workStatus: "",
        trustedBots: ["github-actions", "melodic-automation-lanes"],
        comments: [
          {
            id: 7001,
            authorLogin: "melodic-automation-lanes[bot]",
            authorType: "Bot",
            body: commentBody,
            createdAt: "2026-12-05T12:00:00Z",
            updatedAt: "2026-12-05T12:00:00Z",
          },
        ],
        nowMs: Date.parse("2026-12-05T12:01:00Z"),
      }),
      "utf8",
    );
    const secondDedup = executeCommand({
      command: "evaluate-intake-dedup",
      workspaceDir: dir,
      payloadFile: dedupFile,
    });
    assert.equal(secondDedup.outputs["already-triaged"], "true");
    assert.equal(secondDedup.outputs["existing-comment-id"], "7001");
    assert.equal(
      secondDedup.outputs["dedup-reason"],
      "already-triaged-within-cooldown",
    );

    const settledDedup = executeCommand({
      command: "evaluate-intake-dedup",
      workspaceDir: dir,
      payload: {
        title,
        body,
        workStatus: "agent-ready",
        trustedBots: ["github-actions", "melodic-automation-lanes"],
        comments: [
          {
            id: 7001,
            authorLogin: "melodic-automation-lanes[bot]",
            authorType: "Bot",
            body: commentBody,
            createdAt: "2026-12-05T12:00:00Z",
            updatedAt: "2026-12-05T12:00:00Z",
          },
        ],
        nowMs: Date.parse("2026-12-05T13:00:00Z"),
      },
    });
    assert.equal(settledDedup.outputs["already-triaged"], "true");
    assert.equal(
      settledDedup.outputs["dedup-reason"],
      "already-triaged-work-status",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
