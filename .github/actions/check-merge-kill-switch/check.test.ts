import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { evaluateMergeKillSwitch, main } from "./check.ts";

test("evaluateMergeKillSwitch enables merge only when both ORG_ON and REPO_ON are true", () => {
  assert.deepEqual(
    evaluateMergeKillSwitch({
      ORG_ON: "true",
      REPO_ON: "true",
      PR_NUMBER: "42",
    }),
    { enabled: true, skipStatus: "", skipReason: "", summaryMarkdown: "" },
  );
  for (const env of [
    { ORG_ON: "false", REPO_ON: "true", PR_NUMBER: "42" },
    { ORG_ON: "true", REPO_ON: "", PR_NUMBER: "42" },
    { ORG_ON: "", REPO_ON: "", PR_NUMBER: "42" },
  ]) {
    const res = evaluateMergeKillSwitch(env);
    assert.equal(res.enabled, false);
    assert.equal(res.skipStatus, "skipped-automation-off");
    assert.equal(res.skipReason, "automation-lanes-disabled");
    assert.match(res.summaryMarkdown, /#### Auto-Merge: PR #42/u);
  }
});

test("main writes GITHUB_OUTPUT and GITHUB_STEP_SUMMARY on skip", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "merge-kill-switch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outputPath = path.join(dir, "out");
  const summaryPath = path.join(dir, "summary");
  fs.writeFileSync(outputPath, "");
  fs.writeFileSync(summaryPath, "");

  assert.equal(
    main({
      ORG_ON: "true",
      REPO_ON: "false",
      PR_NUMBER: "99",
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
    }),
    0,
  );
  assert.equal(
    fs.readFileSync(outputPath, "utf8"),
    "enabled=false\nskip-status=skipped-automation-off\nskip-reason=automation-lanes-disabled\n",
  );
  assert.equal(
    fs.readFileSync(summaryPath, "utf8"),
    "#### Auto-Merge: PR #99\n\n- Status: `skipped-automation-off` (`automation-lanes-disabled`)\n",
  );
});
