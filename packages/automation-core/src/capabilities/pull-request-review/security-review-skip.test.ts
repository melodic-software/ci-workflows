import assert from "node:assert/strict";
import test from "node:test";

import {
  isAllowedSecurityCarryForwardDeltaFile,
  isAllowedTestOnlyDeltaFile,
} from "./security-review-skip.ts";

test("isAllowedTestOnlyDeltaFile enforces strict opt-in unit-test carry-forward allowlist", () => {
  for (const allowed of [
    {
      filename: "scripts/plan-lanes.test.sh",
      status: "M",
      oldMode: "100755",
      newMode: "100755",
    },
    {
      filename: "packages/core/src/math.test.ts",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: "plugins/planning/tests/board.spec.py",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: "lib/format.spec.mjs",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
  ]) {
    assert.equal(
      isAllowedTestOnlyDeltaFile(allowed),
      true,
      JSON.stringify(allowed),
    );
    assert.equal(
      isAllowedSecurityCarryForwardDeltaFile(allowed, {
        allowTestOnlyDelta: false,
      }),
      false,
    );
    assert.equal(
      isAllowedSecurityCarryForwardDeltaFile(allowed, {
        allowTestOnlyDelta: true,
      }),
      true,
    );
  }

  for (const rejected of [
    {
      filename: "scripts/plan-lanes.test.sh",
      status: "A",
      oldMode: "000000",
      newMode: "100755",
    },
    {
      filename: "scripts/plan-lanes.test.sh",
      status: "M",
      oldMode: "100644",
      newMode: "100755",
    },
    {
      filename: "scripts/plan-lanes.test.sh",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
      oldFilename: "scripts/old.test.sh",
    },
    {
      filename: "scripts/auth-check.test.ts",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: "plugins/guardrails/hooks/block.test.sh",
      status: "M",
      oldMode: "100755",
      newMode: "100755",
    },
    {
      filename: "plugins/foo/fixtures/sample.test.ts",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: "plugins/foo/evals/score.test.py",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: ".github/scripts/ops.test.cjs",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: "src/app.test.ts",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
    },
    {
      filename: "packages/core/src/math.test.ts",
      status: "M",
      oldMode: "100644",
      newMode: "100644",
      isBinary: true,
    },
  ]) {
    assert.equal(
      isAllowedTestOnlyDeltaFile(rejected),
      false,
      JSON.stringify(rejected),
    );
  }
});
