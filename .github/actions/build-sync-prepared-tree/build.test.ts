import assert from "node:assert/strict";
import test from "node:test";

import { buildSyncPreparedTree } from "./build.ts";

test("buildSyncPreparedTree fails with a sanitized error without leaking git output", () => {
  const stdout: string[] = [];
  const rc = buildSyncPreparedTree(
    { GIT_INDEX_FILE: "/tmp/idx" },
    {
      spawn: () => ({ status: 128, stdout: "", stderr: "secret/path.txt" }),
      writeStdout: (c) => stdout.push(c),
    },
  );
  assert.equal(rc, 1);
  assert.match(stdout.join(""), /Could not find the target's git directory/u);
  assert.doesNotMatch(stdout.join(""), /secret\/path\.txt/u);
});
