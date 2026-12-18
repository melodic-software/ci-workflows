import assert from "node:assert/strict";
import test from "node:test";

import { installWorkflowNamingDeps } from "./install-deps.ts";

test("installWorkflowNamingDeps runs bounded npm ci when naming-lint.mjs exists", () => {
  const calls: Array<readonly string[]> = [];
  const rc = installWorkflowNamingDeps(
    { STANDARDS_ROOT: "/tmp/standards" },
    {
      existsSync: (p) =>
        p ===
        "/tmp/standards/components/github-actions-conventions/naming-lint.mjs",
      spawn: (command, args) => {
        calls.push([command, ...args]);
        return { status: 0 };
      },
      writeStdout: () => {},
    },
  );
  assert.equal(rc, 0);
  assert.deepEqual(calls, [
    [
      "npm",
      "ci",
      "--prefix",
      "/tmp/standards/components/github-actions-conventions",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--fetch-retries=8",
      "--fetch-retry-mintimeout=1000",
      "--fetch-retry-maxtimeout=60000",
    ],
  ]);
});

test("installWorkflowNamingDeps fails closed when naming-lint.mjs is missing", () => {
  const stdout: string[] = [];
  const rc = installWorkflowNamingDeps(
    { STANDARDS_ROOT: "/tmp/standards" },
    {
      existsSync: () => false,
      spawn: () => {
        throw new Error("npm must not run");
      },
      writeStdout: (chunk) => stdout.push(chunk),
    },
  );
  assert.equal(rc, 1);
  assert.match(stdout.join(""), /naming-lint\.mjs is missing/u);
});
