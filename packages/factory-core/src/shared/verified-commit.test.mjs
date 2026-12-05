import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildCreateCommitOnBranchVariables,
  isExpectedHeadMismatchError,
  parseGitRawCachedDiff,
  validateStagedEntries,
} from "./verified-commit.mjs";

test("parseGitRawCachedDiff and validateStagedEntries handle additions, deletions, exec bits, symlinks, and restricted paths", () => {
  const raw = [
    `:000000 100644 ${"0".repeat(40)} ${"a".repeat(40)} A`,
    "src/new.mjs",
    `:100644 100755 ${"a".repeat(40)} ${"b".repeat(40)} M`,
    "scripts/run.sh",
    `:100644 000000 ${"c".repeat(40)} ${"0".repeat(40)} D`,
    "src/old.mjs",
    "",
  ].join("\0");

  const entries = parseGitRawCachedDiff(raw);
  assert.equal(entries.length, 3);
  assert.equal(entries[0]?.status, "A");
  assert.equal(entries[1]?.newMode, "100755");
  assert.equal(entries[2]?.status, "D");

  const okRes = validateStagedEntries(entries);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.hasExecutableModeChange, true);

  const symlinkRes = validateStagedEntries([
    { oldMode: "000000", newMode: "120000", status: "A", path: "src/link" },
  ]);
  assert.equal(symlinkRes.ok, false);
  assert.match(symlinkRes.reason, /120000/u);

  const restrictedRes = validateStagedEntries([
    {
      oldMode: "100644",
      newMode: "100644",
      status: "M",
      path: ".github/workflows/ci.yml",
    },
  ]);
  assert.equal(restrictedRes.ok, false);
  assert.match(restrictedRes.reason, /restricted/u);

  const vars = buildCreateCommitOnBranchVariables({
    repositoryNameWithOwner: "melodic-software/demo",
    branchName: "feat/demo",
    expectedHeadOid: "a".repeat(40),
    headline: "fix(unblock): remediate PR #1 failures",
    additions: [{ path: "src/new.mjs", contents: "Y29uc3QgeCA9IDE7Cg==" }],
    deletions: [{ path: "src/old.mjs" }],
  });
  assert.equal(
    vars.input.branch.repositoryNameWithOwner,
    "melodic-software/demo",
  );
  assert.equal(vars.input.expectedHeadOid, "a".repeat(40));
  assert.equal(vars.input.fileChanges.additions?.length, 1);
  assert.equal(vars.input.fileChanges.deletions?.length, 1);

  assert.equal(
    isExpectedHeadMismatchError(
      'Expected branch to point to "aaaa" but it was "bbbb"',
    ),
    true,
  );
  assert.equal(isExpectedHeadMismatchError("Validation failed"), false);
});
