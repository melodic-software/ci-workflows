import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCheckGraphqlOperations } from "./run.ts";

test("runCheckGraphqlOperations stages package files, runs npm ci, and executes check.cjs with split paths and allowlist", (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gql-run-test-"));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  let stagedFiles: string[] = [];

  const rc = runCheckGraphqlOperations(
    {
      RUNNER_TEMP: tempRoot,
      ROOT: "/caller",
      PATHS: ".github\nsrc/api  scripts",
      ALLOWLIST: ".github/graphql-allowlist.txt",
    },
    {
      nodePath: "node",
      spawn: (command, args) => {
        calls.push({ command, args });
        if (command === "npm") {
          const prefixIdx = args.indexOf("--prefix");
          stagedFiles = fs.readdirSync(args[prefixIdx + 1] ?? "").sort();
        }
        return { status: 0 };
      },
    },
  );

  assert.equal(rc, 0);
  assert.deepEqual(stagedFiles, [
    "check.cjs",
    "package-lock.json",
    "package.json",
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.command, "npm");
  assert.equal(calls[1]?.command, "node");
  assert.deepEqual(calls[1]?.args.slice(1), [
    "--root",
    "/caller",
    "--schema",
    path.resolve(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "schemas",
      "github",
      "schema.docs.graphql.gz",
    ),
    "--allowlist",
    ".github/graphql-allowlist.txt",
    ".github",
    "src/api",
    "scripts",
  ]);
});
