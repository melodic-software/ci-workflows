import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { executeCommand } from "./cli.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "run-factory-core-pr-template-"));
}

test("resolve-pr-template reads local repo template, falls back to org template, then default", () => {
  const dir = makeTempDir();
  try {
    const def = executeCommand({
      command: "resolve-pr-template",
      workspaceDir: dir,
    });
    assert.equal(def.outputs["pr-template-source"], "default");
    assert.deepEqual(JSON.parse(def.outputs["required-sections"]), [
      "Summary",
      "Fix",
      "Verification",
      "Related",
    ]);

    const fromOrg = executeCommand({
      command: "resolve-pr-template",
      workspaceDir: dir,
      payload: {
        orgTemplate: "## Context\n\n## Changes\n\n## Testing\n",
      },
    });
    assert.equal(fromOrg.outputs["pr-template-source"], "org");
    assert.deepEqual(JSON.parse(fromOrg.outputs["required-sections"]), [
      "Context",
      "Changes",
      "Testing",
    ]);

    mkdirSync(path.join(dir, ".github"), { recursive: true });
    writeFileSync(
      path.join(dir, ".github", "PULL_REQUEST_TEMPLATE.md"),
      "<!-- ## Ignored -->\n## Motivation\n\n## Rollout\n",
      "utf8",
    );
    const fromRepo = executeCommand({
      command: "resolve-pr-template",
      workspaceDir: dir,
      payload: {
        orgTemplate: "## Context\n\n## Changes\n",
      },
    });
    assert.equal(fromRepo.outputs["pr-template-source"], "repo");
    assert.deepEqual(JSON.parse(fromRepo.outputs["required-sections"]), [
      "Motivation",
      "Rollout",
    ]);

    assert.throws(
      () =>
        executeCommand({
          command: "resolve-pr-template",
          workspaceDir: dir,
          payload: { templatePath: "../escape.md" },
        }),
      /escapes root/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalize-pr-body enforces dynamic required sections and issue linkage", () => {
  const dir = makeTempDir();
  try {
    const res = executeCommand({
      command: "normalize-pr-body",
      workspaceDir: dir,
      payload: {
        body: "#99 fixes the leak.",
        requiredSections: ["Motivation", "Testing", "Related"],
        summary: "Fixes memory leak",
        issueNumber: 99,
        verificationNote: "Ran `node --test`.",
      },
    });
    assert.match(res.outputs["pr-body"], /^## Motivation$/mu);
    assert.match(res.outputs["pr-body"], /^## Testing$/mu);
    assert.match(res.outputs["pr-body"], /^## Related\n\nCloses #99$/mu);
    assert.doesNotMatch(res.outputs["pr-body"], /^#99/mu);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
