import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";

import { resolveTriageInvestigationHandoff } from "#automation-core";
import { executeCommandAsync } from "./cli.ts";
import { writeOutputs } from "./commands/shared.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("unblock commands evaluate eligibility, render sticky comments, and validate threads", async () => {
  const tmp = makeTempDir("unblock-e2e-");
  try {
    const evalRes = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 77,
        headSha: "b".repeat(40),
        baseRef: "main",
        prState: "OPEN",
        failingChecks: [
          { name: "unit", conclusion: "FAILURE", logTail: "ERROR test failed" },
        ],
        comments: [],
      },
    });
    assert.equal(evalRes.outputs["unblock-eligible"], "true");
    assert.match(evalRes.outputs["unblock-prompt"] ?? "", /unit/);

    const collected = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 77,
        headSha: "b".repeat(40),
        baseRef: "main",
        prState: "OPEN",
        failingChecks: [
          {
            name: "lint",
            conclusion: "failure",
            excerpt: "",
            annotations: [
              ...Array.from({ length: 10 }, (_, i) => ({
                annotation_level: "warning",
                message: `${i} ${"w".repeat(1100)}`,
              })),
              {
                annotation_level: "failure",
                message: Array.from(
                  { length: 15 },
                  (_, i) => `case ${i}.`,
                ).join("\r\n\r\n"),
              },
            ],
            rawLog: [
              ...Array.from({ length: 250 }, (_, i) => `setup ${i} done`),
              "##[error]src/a.ts: unused import",
              ...Array.from({ length: 250 }, (_, i) => `step ${i} done`),
            ].join("\n"),
          },
          { name: "app", conclusion: "failure", excerpt: "app summary" },
        ],
        comments: [],
      },
    });
    const collectedPrompt = collected.outputs["unblock-prompt"] ?? "";
    for (let i = 0; i < 15; i += 1) {
      assert.ok(collectedPrompt.includes(`case ${i}.`), `case ${i}`);
    }
    assert.doesNotMatch(collectedPrompt, /##\[error\]\s*$/mu);
    assert.match(collectedPrompt, /unused import/);
    assert.match(collectedPrompt, /step 235 done/);
    assert.match(collectedPrompt, /app summary/);

    const commentRes = await executeCommandAsync({
      command: "render-unblock-comment",
      workspaceDir: tmp,
      payload: {
        status: "unblocked",
        round: 1,
        maxRounds: 3,
        headSha: "bbbb1234",
      },
    });
    assert.match(
      commentRes.outputs["comment-body"] ?? "",
      /<!-- automation-unblock-pull-request -->/,
    );

    const outputFile = path.join(tmp, "unblock-output.json");
    const contextFile = path.join(tmp, "unblock-context.json");
    writeFileSync(
      outputFile,
      JSON.stringify({
        verification_passed: true,
        resolved_threads: [
          { id: "bot-1", reply: "fixed <!-- x --> for @someone" },
          { id: "human-1", reply: "should reject" },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      contextFile,
      JSON.stringify({
        unresolvedThreads: [
          { id: "bot-1", autoResolvable: true, authorLogin: "claude" },
          { id: "human-1", autoResolvable: false, authorLogin: "reviewer" },
        ],
      }),
      "utf8",
    );
    const valRes = await executeCommandAsync({
      command: "validate-resolved-threads",
      workspaceDir: tmp,
      payload: { outputFile, contextFile },
    });
    assert.equal(valRes.outputs["rejected-thread-count"], "1");
    assert.deepEqual(
      JSON.parse(valRes.outputs["validated-threads-json"] ?? "[]"),
      [{ id: "bot-1", reply: "fixed &lt;!-- x --&gt; for @\u200Bsomeone" }],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluate-unblock reads the round count from rendered unblock comments", async () => {
  const tmp = makeTempDir("unblock-rounds-");
  try {
    const comments: { readonly authorLogin: string; readonly body: string }[] =
      [];
    const evaluate = async (headSha: string) =>
      await executeCommandAsync({
        command: "evaluate-unblock",
        workspaceDir: tmp,
        payload: {
          unblockEnabled: true,
          prNumber: 79,
          headSha,
          baseRef: "main",
          prState: "OPEN",
          failingChecks: [
            { name: "unit", conclusion: "failure", excerpt: "test failed" },
          ],
          comments: [...comments],
        },
      });
    const render = async (
      headSha: string,
      round: number,
      status: string,
      marker: string,
    ) => {
      const rendered = await executeCommandAsync({
        command: "render-unblock-comment",
        workspaceDir: tmp,
        payload: {
          status,
          round,
          maxRounds: 3,
          sha: headSha.slice(0, 12),
          headSha: headSha.slice(0, 12),
          summary: "Round result",
          marker,
          pushFailureMarker: "",
        },
      });
      comments.push({
        authorLogin: "github-actions[bot]",
        body: rendered.outputs["comment-body"] ?? "",
      });
    };
    for (const [index, char] of ["a", "b", "c"].entries()) {
      const headSha = char.repeat(40);
      const evalRes = await evaluate(headSha);
      assert.equal(evalRes.outputs["unblock-status"], "eligible");
      assert.equal(evalRes.outputs["unblock-round"], String(index + 1));
      if (char === "b") {
        await render(headSha, index + 1, "push-failed", "");
        const retry = await evaluate(headSha);
        assert.equal(retry.outputs["unblock-status"], "eligible");
        assert.equal(retry.outputs["unblock-round"], String(index + 1));
      }
      await render(
        headSha,
        index + 1,
        "unblocked",
        evalRes.outputs["unblock-marker"] ?? "",
      );
    }
    const sameHead = await evaluate("c".repeat(40));
    assert.equal(sameHead.outputs["unblock-status"], "already-attempted-head");
    const nextHead = await evaluate("d".repeat(40));
    assert.equal(nextHead.outputs["unblock-status"], "escalate-max-rounds");
    assert.equal(nextHead.outputs["unblock-should-escalate"], "true");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluate-unblock takes the higher of the pushed rounds and the comment's round", async () => {
  const tmp = makeTempDir("unblock-rounds-");
  const evaluate = async (pushedUnblockRounds: number, attempt: number) => {
    const { outputs } = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 79,
        headSha: "d".repeat(40),
        baseRef: "main",
        prState: "OPEN",
        failingChecks: [{ name: "unit", conclusion: "failure", excerpt: "x" }],
        pushedUnblockRounds,
        comments:
          attempt > 0
            ? [
                {
                  authorLogin: "melodic-automation-lanes[bot]",
                  body: `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${"a".repeat(40)} attempt=${attempt} -->`,
                },
              ]
            : [],
      },
    });
    return [outputs["unblock-status"], outputs["unblock-round"]];
  };
  try {
    assert.deepEqual(await evaluate(0, 0), ["eligible", "1"]);
    assert.deepEqual(await evaluate(2, 0), ["eligible", "3"]);
    assert.deepEqual(await evaluate(1, 2), ["eligible", "3"]);
    assert.deepEqual(await evaluate(3, 0), ["escalate-max-rounds", "3"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluate-unblock keeps other annotations that start like log boilerplate", async () => {
  const tmp = makeTempDir("unblock-annotations-");
  try {
    const res = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 78,
        headSha: "c".repeat(40),
        baseRef: "main",
        prState: "OPEN",
        failingChecks: [
          {
            name: "lint",
            conclusion: "failure",
            excerpt: "",
            annotations: [
              {
                annotation_level: "warning",
                message: "npm warn deprecated left-pad",
              },
              { annotation_level: "warning", message: "Node 20 is deprecated" },
              {
                annotation_level: "failure",
                message: "src/a.ts: unused import",
              },
            ],
          },
        ],
        comments: [],
      },
    });
    const prompt = res.outputs["unblock-prompt"] ?? "";
    assert.match(prompt, /unused import/);
    assert.match(
      prompt,
      /Other annotations: npm warn deprecated left-pad \| Node 20 is deprecated/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluate-unblock scopes merge_group dedup keys, preserves source=merge_group, and plans stale-base sync", async () => {
  const tmp = makeTempDir("unblock-merge-group-");
  const headSha = "a".repeat(40);
  const mgSha1 = "b".repeat(40);
  const mgSha2 = "c".repeat(40);
  const baseSha = "d".repeat(40);
  try {
    const priorNonPushMarker = {
      authorLogin: "github-actions[bot]",
      body: `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${headSha} attempt=1 -->`,
    };

    const repeatNonPush = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 22430,
        headSha,
        headRef: "feat/mg-pr",
        baseRef: "main",
        prState: "OPEN",
        failingChecks: [{ name: "unit", conclusion: "failure", excerpt: "x" }],
        comments: [priorNonPushMarker],
      },
    });
    assert.equal(
      repeatNonPush.outputs["unblock-status"],
      "already-attempted-head",
    );
    assert.equal(repeatNonPush.outputs["stale-base-should-merge"], "false");

    const payloadFile = path.join(tmp, "eval-mg.json");
    writeFileSync(
      payloadFile,
      JSON.stringify({
        unblockEnabled: true,
        prNumber: 22430,
        headSha,
        headRef: "feat/mg-pr",
        baseRef: "main",
        prState: "OPEN",
        mergeable: "MERGEABLE",
        mergeStateStatus: "BEHIND",
        triggerEvent: "merge_group",
        failedRunId: "50079927212",
        failedHeadSha: mgSha1,
        mergeGroupBaseSha: baseSha,
        staleBaseSync: "merge",
        conflictAction: "escalate",
        failingChecks: [
          {
            name: "Queue Check",
            conclusion: "failure",
            source: "merge_group",
            excerpt: "failed against main",
          },
        ],
        comments: [priorNonPushMarker],
      }),
      "utf8",
    );
    const mgFirst = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payloadFile,
    });
    assert.equal(mgFirst.outputs["unblock-eligible"], "true");
    assert.equal(mgFirst.outputs["unblock-round"], "2");
    assert.equal(
      mgFirst.outputs["unblock-attempt-key"],
      `${headSha}:merge_group:${mgSha1}`,
    );
    assert.equal(mgFirst.outputs["stale-base-should-merge"], "true");
    const plan = JSON.parse(mgFirst.outputs["stale-base-plan-json"] ?? "{}");
    assert.equal(plan.targetBranch, "feat/mg-pr");
    assert.equal(plan.sourceRef, baseSha);
    assert.equal(plan.conflictAction, "escalate");
    assert.match(
      mgFirst.outputs["unblock-prompt"] ?? "",
      /Queue Check \(source: merge_group\)/u,
    );
    assert.match(mgFirst.outputs["unblock-prompt"] ?? "", /run=50079927212/u);
    const persisted = JSON.parse(readFileSync(payloadFile, "utf8"));
    assert.equal(persisted.failingChecks[0].source, "merge_group");

    const mgRepeat = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 22430,
        headSha,
        headRef: "feat/mg-pr",
        baseRef: "main",
        prState: "OPEN",
        triggerEvent: "merge_group",
        failedHeadSha: mgSha1,
        failingChecks: [{ name: "Queue Check", conclusion: "failure" }],
        comments: [
          priorNonPushMarker,
          {
            authorLogin: "github-actions[bot]",
            body: mgFirst.outputs["unblock-marker"] ?? "",
          },
        ],
      },
    });
    assert.equal(mgRepeat.outputs["unblock-status"], "already-attempted-head");

    const mgNewer = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 22430,
        headSha,
        headRef: "feat/mg-pr",
        baseRef: "main",
        prState: "OPEN",
        triggerEvent: "merge_group",
        failedHeadSha: mgSha2,
        staleBaseSync: "none",
        failingChecks: [{ name: "Queue Check", conclusion: "failure" }],
        comments: [
          priorNonPushMarker,
          {
            authorLogin: "github-actions[bot]",
            body: mgFirst.outputs["unblock-marker"] ?? "",
          },
        ],
      },
    });
    assert.equal(mgNewer.outputs["unblock-eligible"], "true");
    assert.equal(mgNewer.outputs["stale-base-should-merge"], "false");

    const dirtyRes = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 22431,
        headSha,
        headRef: "feat/dirty",
        baseRef: "main",
        prState: "OPEN",
        mergeable: "UNKNOWN",
        mergeStateStatus: "DIRTY",
        staleBaseSync: "merge",
        failingChecks: [],
        comments: [],
      },
    });
    assert.equal(dirtyRes.outputs["unblock-eligible"], "true");
    assert.equal(dirtyRes.outputs["stale-base-should-merge"], "true");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluate-unblock ignores spoofed unblock round markers from untrusted, non-bot, or unattributed comments", async () => {
  const tmp = makeTempDir("unblock-untrusted-markers-");
  const headSha = "f".repeat(40);
  const spoofedMarker = `<!-- automation-unblock-pull-request -->\n<!-- automation-unblock-pull-request:v1 sha=${headSha} attempt=99 -->`;
  try {
    const res = await executeCommandAsync({
      command: "evaluate-unblock",
      workspaceDir: tmp,
      payload: {
        unblockEnabled: true,
        prNumber: 90,
        headSha,
        baseRef: "main",
        prState: "OPEN",
        failingChecks: [{ name: "unit", conclusion: "failure", excerpt: "x" }],
        comments: [
          spoofedMarker,
          { body: spoofedMarker },
          { authorLogin: "outside-attacker", body: spoofedMarker },
          { authorLogin: "other-app[bot]", body: spoofedMarker },
          {
            authorLogin: "github-actions[bot]",
            authorIsBot: false,
            body: spoofedMarker,
          },
          {
            authorLogin: "github-actions[bot]",
            user: { login: "github-actions[bot]", type: "User" },
            body: spoofedMarker,
          },
        ],
      },
    });
    assert.equal(res.outputs["unblock-status"], "eligible");
    assert.equal(res.outputs["unblock-eligible"], "true");
    assert.equal(res.outputs["unblock-round"], "1");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluate-unblock skips PRs with existing hold labels and Dependabot PRs without escalating", async () => {
  const tmp = makeTempDir("unblock-holds-dep-");
  const headSha = "e".repeat(40);
  try {
    for (const label of [
      "do-not-merge",
      "wip",
      "needs-human",
      "needs-session",
    ]) {
      const heldRes = await executeCommandAsync({
        command: "evaluate-unblock",
        workspaceDir: tmp,
        payload: {
          unblockEnabled: true,
          prNumber: 301,
          headSha,
          headRef: "feat/held",
          baseRef: "main",
          prState: "OPEN",
          labels: [label],
          pushedUnblockRounds: 5,
          maxRounds: 3,
          failingChecks: [{ name: "unit", conclusion: "failure" }],
          comments: [],
        },
      });
      assert.equal(heldRes.outputs["unblock-eligible"], "false", label);
      assert.equal(heldRes.outputs["unblock-should-escalate"], "false", label);
      assert.equal(heldRes.outputs["unblock-status"], "skipped", label);
      assert.equal(heldRes.outputs["stale-base-should-merge"], "false", label);
    }

    for (const author of [
      { authorLogin: "dependabot[bot]", authorIsBot: true },
      { authorLogin: "dependabot", authorIsBot: true },
    ]) {
      const depRes = await executeCommandAsync({
        command: "evaluate-unblock",
        workspaceDir: tmp,
        payload: {
          unblockEnabled: true,
          prNumber: 302,
          headSha,
          headRef: "dependabot/npm/biome-2.6.11",
          baseRef: "main",
          prState: "OPEN",
          ...author,
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
          staleBaseSync: "merge",
          pushedUnblockRounds: 4,
          maxRounds: 3,
          failingChecks: [{ name: "unit", conclusion: "failure" }],
          comments: [],
        },
      });
      assert.equal(depRes.outputs["unblock-eligible"], "false");
      assert.equal(depRes.outputs["unblock-should-escalate"], "false");
      assert.equal(depRes.outputs["unblock-status"], "skipped");
      assert.equal(depRes.outputs["stale-base-should-merge"], "false");
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("work-simplify subcommands allocate WIP slots, triage threads, check cadence, and normalize PR bodies", async () => {
  const tmp = makeTempDir("work-simplify-e2e-");
  try {
    const slotRes = await executeCommandAsync({
      command: "allocate-wip-slots",
      workspaceDir: tmp,
      payload: {
        candidates: [{ number: 12, labels: ["agent-ready"] }],
        openPullRequests: [],
        maxConcurrent: 2,
      },
    });
    assert.equal(slotRes.outputs["selected-issue"], "12");
    assert.equal(slotRes.outputs["slot-id"], "slot-1");

    const botRes = await executeCommandAsync({
      command: "triage-bot-threads",
      workspaceDir: tmp,
      payload: {
        threads: [
          {
            id: "t1",
            resolved: false,
            outdated: true,
            authorLogin: "github-actions[bot]",
          },
          {
            id: "t2",
            resolved: false,
            outdated: false,
            authorLogin: "maintainer",
          },
        ],
      },
    });
    assert.deepEqual(JSON.parse(botRes.outputs["auto-resolve-ids"] ?? "[]"), [
      "t1",
    ]);
    assert.equal(botRes.outputs["invariant-protected-count"], "1");

    const cadenceRes = await executeCommandAsync({
      command: "evaluate-simplify-cadence",
      workspaceDir: process.cwd(),
      payload: {
        trigger: "post-merge-count",
        everyMerges: 5,
        mergesSinceLastRun: 5,
      },
    });
    assert.equal(cadenceRes.outputs["simplify-should-run"], "true");

    const tmplRes = await executeCommandAsync({
      command: "resolve-pr-template",
      workspaceDir: process.cwd(),
      payload: { orgTemplate: "## Summary\nx\n## Verification\ny\n" },
    });
    assert.equal(tmplRes.outputs["pr-template-source"], "org");

    const normRes = await executeCommandAsync({
      command: "normalize-pr-body",
      workspaceDir: tmp,
      payload: { summary: "Fixed issue cleanly", issueNumber: 12 },
    });
    assert.match(normRes.outputs["pr-body"] ?? "", /Closes #12/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("work-triage, investigation, and findings-proposals execute cleanly and round-trip handoff", async () => {
  const tmp = makeTempDir("triage-invest-e2e-");
  try {
    const admRes = await executeCommandAsync({
      command: "evaluate-work-triage-admission",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        title: "Fix bug",
        body: "## Acceptance Criteria\n- [ ] Passes unit tests\n",
        authorLogin: "maintainer",
        authorAssociation: "OWNER",
        labels: ["bug"],
        scopeFiles: { "SCOPE.md": "## Legacy Scope\nIgnore legacy foo.\n" },
      },
    });
    assert.equal(admRes.outputs["triage-admitted"], "true");
    assert.equal(admRes.outputs["scope-excluded"], "false");

    const dedupRes = await executeCommandAsync({
      command: "evaluate-work-triage-dedup",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        title: "Fix bug",
        body: "abc",
        openPullRequests: [],
      },
    });
    assert.equal(dedupRes.outputs["already-triaged"], "false");

    const preRes = await executeCommandAsync({
      command: "preclassify-work-triage",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        title: "Add feature X",
        body: "Design new module",
        labels: ["feature"],
        authorLogin: "maintainer",
        authorAssociation: "MEMBER",
      },
    });
    assert.equal(preRes.outputs["deterministic-feature"], "true");
    assert.equal(preRes.outputs["trusted-org-author"], "true");

    const triageComment = await executeCommandAsync({
      command: "render-triage-comment",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        outcome: "ready",
        nextAction: "explore",
        bodySha256: "abc123def456",
      },
    });
    assert.match(
      triageComment.outputs["comment-body"] ?? "",
      /<!-- automation-work-triage -->/,
    );

    const chainRes = await executeCommandAsync({
      command: "evaluate-triage-investigation-chain",
      workspaceDir: tmp,
      payload: { issueNumber: 88, admitted: true, explorationCompleted: false },
    });
    assert.equal(chainRes.outputs["investigation-chain-allowed"], "true");

    const handoffFile = path.join(tmp, "triage-handoff.json");
    await executeCommandAsync({
      command: "build-triage-investigation-handoff",
      workspaceDir: tmp,
      traceparent: `00-${"1".repeat(32)}-${"2".repeat(16)}-01`,
      payload: {
        issueNumber: 88,
        commandLabel: "needs-exploration",
        nextAction: "explore",
        bodySha256: "deadbeef",
        outputFile: handoffFile,
      },
    });
    const roundTripped = resolveTriageInvestigationHandoff(
      JSON.parse(readFileSync(handoffFile, "utf8")),
    );
    assert.equal(roundTripped.ok, true);

    const fixPre = await executeCommandAsync({
      command: "evaluate-existing-fix-precheck",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        candidatePaths: ["src/a.ts"],
        recentDefaultBranchCommits: [
          { sha: "1234", message: "fix #88", changedPaths: ["src/a.ts"] },
        ],
      },
    });
    assert.equal(fixPre.outputs["existing-fix-mode"], "candidate-existing-fix");

    await executeCommandAsync({
      command: "plan-exploration-scope",
      workspaceDir: tmp,
      payload: { issueNumber: 88, targetPaths: ["src/a.ts"] },
    });
    await executeCommandAsync({
      command: "plan-investigation-phases",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        explorationCompleted: true,
        needsPrototype: true,
      },
    });
    const expComment = await executeCommandAsync({
      command: "render-exploration-comment",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        outcome: "reproduced",
        sha: "deadbeef",
        summary: "Reproduced",
      },
    });
    assert.match(
      expComment.outputs["comment-body"] ?? "",
      /<!-- automation-exploration -->/,
    );

    const invComment = await executeCommandAsync({
      command: "render-investigation-comment",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        branchName: "investigation/item-88",
        outcome: "ready",
      },
    });
    assert.match(
      invComment.outputs["comment-body"] ?? "",
      /<!-- automation-research -->/,
    );

    const compRes = await executeCommandAsync({
      command: "plan-investigation-compensation",
      workspaceDir: tmp,
      payload: {
        issueNumber: 88,
        branchName: "investigation/item-88",
        branchCreated: true,
      },
    });
    assert.equal(compRes.outputs["compensation-required"], "true");

    const conwipRes = await executeCommandAsync({
      command: "evaluate-work-admission",
      workspaceDir: tmp,
      payload: {
        openWorkPullRequests: 0,
        readyWorkItemsCount: 3,
        policy: { enabled: true, lowWater: 1, highWater: 3 },
      },
    });
    assert.equal(conwipRes.outputs["work-admission-should-replenish"], "true");

    const aggRes = await executeCommandAsync({
      command: "aggregate-findings",
      workspaceDir: tmp,
      payload: {
        findings: [
          {
            title: "High cyclomatic",
            summary: "Split helper",
            severity: "medium",
            path: "src/x.ts",
            ruleId: "cpx",
          },
        ],
      },
    });
    const propRes = await executeCommandAsync({
      command: "render-findings-proposals",
      workspaceDir: tmp,
      payload: { aggregateResultJson: aggRes.outputs["result-json"] },
    });
    assert.equal(propRes.outputs["proposals-count"], "1");

    const fieldQueueRes = await executeCommandAsync({
      command: "allocate-wip-slots",
      workspaceDir: tmp,
      payload: {
        maxConcurrent: 2,
        activeWork: [{ issueNumber: -900, slotId: "slot-1" }],
        openPullRequests: [
          {
            number: 51,
            headRef: "automation/issue-12",
            body: "Automated PR",
            authorLogin: "github-actions[bot]",
            authorType: "Bot",
            isDraft: false,
          },
          {
            number: 52,
            headRef: "dependabot/npm/biome",
            body: "Resolves #15",
            authorLogin: "dependabot[bot]",
            authorType: "Bot",
            isDraft: false,
          },
        ],
        candidates: [
          {
            number: 12,
            labels: [],
            workStatus: "agent-ready",
            ready: true,
          },
          {
            number: 15,
            labels: [],
            workStatus: "agent-ready",
            ready: true,
          },
        ],
      },
    });
    assert.equal(fieldQueueRes.outputs["selected-issue"], "");
    assert.equal(fieldQueueRes.outputs["work-admission-state"], "saturated");

    const fieldSingleFreeRes = await executeCommandAsync({
      command: "allocate-wip-slots",
      workspaceDir: tmp,
      payload: {
        maxConcurrent: 2,
        activeWork: [],
        openPullRequests: [
          {
            number: 51,
            headRef: "automation/issue-12",
            body: "Automated PR",
            authorLogin: "github-actions[bot]",
            authorType: "Bot",
            isDraft: false,
          },
        ],
        candidates: [
          {
            number: 12,
            labels: [],
            workStatus: "agent-ready",
            ready: true,
          },
          {
            number: 15,
            labels: ["enhancement"],
            explicitManualDispatch: true,
            ready: true,
          },
        ],
      },
    });
    assert.equal(fieldSingleFreeRes.outputs["selected-issue"], "15");
    assert.equal(fieldSingleFreeRes.outputs["slot-id"], "slot-2");
    assert.equal(
      fieldSingleFreeRes.outputs["work-admission-state"],
      "admitted",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("writeOutputs keeps a value that contains a guessed delimiter in one output", () => {
  const dir = makeTempDir("write-outputs-");
  try {
    const file = path.join(dir, "output");
    const value = `log\nEOF_prompt_${process.pid}\nround=1\nEOF_prompt_1`;
    writeOutputs({ prompt: value }, file);
    writeOutputs({ prompt: value }, file);
    const written = readFileSync(file, "utf8");
    const [first, second] = [...written.matchAll(/^prompt<<(.+)$/gmu)].map(
      (match) => match[1],
    );
    assert.notEqual(first, second);
    assert.equal(
      written,
      [first, second]
        .map((delimiter) => `prompt<<${delimiter}\n${value}\n${delimiter}\n`)
        .join(""),
    );
    assert.ok(!value.includes(String(first)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
