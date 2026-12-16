import assert from "node:assert/strict";
import test from "node:test";

import { loadConfigStrict } from "./index.ts";

const MERGE_WORKFLOW = ".github/workflows/merge-pull-request.yml";

test("checks.ratchets.maxWorkflowInputsByFile parses per-file limits and defaults to empty", () => {
  const defaulted = loadConfigStrict({ schemaVersion: 1 });
  assert.deepEqual(defaulted.checks.ratchets.maxWorkflowInputsByFile, {});

  const configured = loadConfigStrict({
    schemaVersion: 1,
    checks: {
      ratchets: {
        maxWorkflowInputs: 7,
        maxWorkflowInputsByFile: { [MERGE_WORKFLOW]: 13 },
      },
    },
  });
  assert.equal(configured.checks.ratchets.maxWorkflowInputs, 7);
  assert.deepEqual(configured.checks.ratchets.maxWorkflowInputsByFile, {
    [MERGE_WORKFLOW]: 13,
  });
});

test("checks.ratchets.maxWorkflowInputsByFile rejects a limit that is not a positive integer", () => {
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          ratchets: { maxWorkflowInputsByFile: { [MERGE_WORKFLOW]: 0 } },
        },
      }),
    /checks\.ratchets\.maxWorkflowInputsByFile/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          ratchets: {
            maxWorkflowInputsByFile: { [MERGE_WORKFLOW]: 13.5 },
          },
        },
      }),
    /checks\.ratchets\.maxWorkflowInputsByFile/u,
  );
  assert.throws(
    () =>
      loadConfigStrict({
        schemaVersion: 1,
        checks: {
          ratchets: { maxWorkflowInputsByFile: [MERGE_WORKFLOW] },
        },
      }),
    /checks\.ratchets\.maxWorkflowInputsByFile/u,
  );
});

test("checks.ratchets.maxWorkflowInputsByFile rejects keys that are not repo-relative workflow paths", () => {
  for (const key of [
    `./${MERGE_WORKFLOW}`,
    ".github\\workflows\\merge-pull-request.yml",
    ".github/actions/reconcile-auto-merge/action.yml",
    ".github/workflows/nested/merge.yml",
  ]) {
    assert.throws(
      () =>
        loadConfigStrict({
          schemaVersion: 1,
          checks: {
            ratchets: { maxWorkflowInputsByFile: { [key]: 13 } },
          },
        }),
      /checks\.ratchets\.maxWorkflowInputsByFile/u,
      key,
    );
  }
});
