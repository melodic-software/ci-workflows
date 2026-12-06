import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand } from "./cli.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("evaluate-intake-admission loads workspace .out-of-scope/ and SCOPE.md and excludes declined proposals", () => {
  const tmp = makeTempDir("rfc-intake-admission-");
  try {
    fs.mkdirSync(path.join(tmp, ".out-of-scope"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".out-of-scope", "declined-graphql.md"),
      "keywords: graphql, federation\nreason: GraphQL federation is out of scope for this repo\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(tmp, "SCOPE.md"),
      "# Scope\n\n## Out of scope\n\n- Legacy `custom-lint-rule` rewrites in `legacy/old-dir/`\n",
      "utf8",
    );

    const declined = executeCommand({
      command: "evaluate-intake-admission",
      workspaceDir: tmp,
      payload: {
        title: "Add GraphQL federation gateway",
        body: "Proposal to adopt graphql federation.",
        labels: ["enhancement"],
        needsHuman: false,
        scopeMemoryPaths: [".out-of-scope/", "SCOPE.md"],
      },
    });
    assert.equal(declined.outputs["scope-excluded"], "true");
    assert.equal(declined.outputs["intake-admitted"], "false");
    assert.match(
      declined.outputs["scope-exclusion-reason"],
      /declined-graphql\.md/u,
    );

    const allowed = executeCommand({
      command: "evaluate-intake-admission",
      workspaceDir: tmp,
      payload: {
        title: "Fix retry timeout handling",
        body: "Ensure bounded retries honor retry-after.",
        labels: ["bug", "main-red"],
        needsHuman: false,
        conwipEnabled: true,
        readyQueueCount: 30,
        conwipHighWater: 25,
        scopeMemoryPaths: [".out-of-scope/", "SCOPE.md"],
      },
    });
    assert.equal(allowed.outputs["scope-excluded"], "false");
    assert.equal(allowed.outputs["intake-admitted"], "true");
    assert.equal(allowed.outputs["intake-bypassed-backpressure"], "true");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluate-intake-admission ignores symlinks escaping workspace root", () => {
  const tmp = makeTempDir("rfc-intake-symlink-");
  const outside = makeTempDir("rfc-intake-outside-");
  try {
    const outsideFile = path.join(outside, "secret.md");
    fs.writeFileSync(
      outsideFile,
      "keywords: escape\nreason: outside file\n",
      "utf8",
    );
    fs.mkdirSync(path.join(tmp, ".out-of-scope"), { recursive: true });
    fs.symlinkSync(outsideFile, path.join(tmp, ".out-of-scope", "escape.md"));

    const res = executeCommand({
      command: "evaluate-intake-admission",
      workspaceDir: tmp,
      payload: {
        title: "Escape check",
        body: "escape keyword should not match symlinked external file",
        labels: [],
        needsHuman: false,
        scopeMemoryPaths: [".out-of-scope/"],
      },
    });
    assert.equal(res.outputs["scope-excluded"], "false");
    assert.equal(res.outputs["intake-admitted"], "true");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("render-findings-proposals produces marker-deduped sanitized issue drafts bounded by maxProposals", () => {
  const tmp = makeTempDir("rfc-findings-proposals-");
  try {
    const res = executeCommand({
      command: "render-findings-proposals",
      workspaceDir: tmp,
      payload: {
        maxProposals: 1,
        proposals: [
          {
            signature: "sweep-buffer::no-unused-vars",
            kind: "root-cause-fix",
            ruleId: "no-unused-vars",
            category: "sweep-buffer",
            occurrenceCount: 4,
            affectedPaths: ["src/a.ts", "src/b.ts"],
            findingIds: ["issue-10", "issue-11", "issue-12", "issue-13"],
            proposedAction:
              "Add root-cause lint ratchet for @team no-unused-vars",
          },
          {
            signature: "sweep-buffer::second-rule",
            kind: "root-cause-fix",
            ruleId: "second-rule",
            category: "sweep-buffer",
            occurrenceCount: 3,
            affectedPaths: ["src/c.ts"],
            findingIds: ["issue-14", "issue-15", "issue-16"],
            proposedAction: "Second proposal truncated by cap",
          },
        ],
      },
    });
    assert.equal(res.outputs["proposals-count"], "1");
    const drafts = JSON.parse(res.outputs["proposals-json"]);
    assert.equal(drafts.length, 1);
    assert.match(
      drafts[0].marker,
      /^<!-- factory-findings-proposal:[0-9a-f]{16} -->$/u,
    );
    assert.match(drafts[0].title, /no-unused-vars/u);
    assert.equal(drafts[0].body.includes(drafts[0].marker), true);
    assert.equal(drafts[0].body.includes("@\u200bteam"), true);
    assert.equal(drafts[0].body.includes("issue-10"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("plan-dossier-compensation computes rollback actions and step summary on tracker write failure", () => {
  const tmp = makeTempDir("rfc-dossier-comp-");
  try {
    const clean = executeCommand({
      command: "plan-dossier-compensation",
      workspaceDir: tmp,
      payload: {
        issueNumber: 42,
        dossierBranch: "dossier/issue-42",
        branchPushed: true,
        labelsAdded: ["explored"],
        labelsRemoved: ["needs-exploration"],
        trackerWriteError: null,
      },
    });
    assert.equal(clean.outputs["compensation-required"], "false");
    assert.deepEqual(JSON.parse(clean.outputs["compensation-actions"]), []);

    const failed = executeCommand({
      command: "plan-dossier-compensation",
      workspaceDir: tmp,
      payload: {
        issueNumber: 42,
        dossierBranch: "dossier/issue-42",
        branchPushed: true,
        labelsAdded: ["explored"],
        labelsRemoved: ["needs-exploration"],
        trackerWriteError: "GitHub API 503 removing command label",
      },
    });
    assert.equal(failed.outputs["compensation-required"], "true");
    assert.deepEqual(JSON.parse(failed.outputs["compensation-actions"]), [
      "revert-added-labels:explored",
      "restore-command-labels:needs-exploration",
      "mark-branch-reconcile-pending:dossier/issue-42",
    ]);
    assert.match(failed.summaryMarkdown, /dossier\/issue-42/u);
    assert.match(failed.summaryMarkdown, /compensation/iu);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
