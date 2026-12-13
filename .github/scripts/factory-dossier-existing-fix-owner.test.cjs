"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const REPO_ROOT = path.join(__dirname, "..", "..");
const DOSSIER = path.join(
  REPO_ROOT,
  "packages",
  "factory-core",
  "src",
  "slices",
  "dossier",
);

function read(...segments) {
  return fs.readFileSync(path.join(...segments), "utf8");
}

test("only one dossier lane per run checks for an existing fix", () => {
  const plan = read(
    REPO_ROOT,
    ".github",
    "scripts",
    "factory-dossier-plan-phases.sh",
  );
  assert.match(plan, /needs-exploration\) run_explore="true" ;;/u);
  assert.match(plan, /needs-research\) run_research="true" ;;/u);
  assert.match(
    plan,
    /all \| needs-prototype\)\n\s+run_explore="true"\n\s+run_research="true"/u,
  );

  const explore = read(DOSSIER, "dossier-explore.md");
  assert.match(explore, /already resolved on the default branch/u);

  const research = read(DOSSIER, "dossier-research.md");
  assert.match(
    research,
    /`command_label` in `context\.json` is `needs-research`, no explore lane runs, so check whether the issue is already satisfied/u,
  );
  assert.match(
    research,
    /when it is `all` or `needs-prototype`, the parallel explore lane makes that check, so skip it/u,
  );
  assert.match(
    research,
    /Whenever you confirm an existing fix, set `existing_fix_detected: true`/u,
  );
});
