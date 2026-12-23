import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

test("buildSyncPreparedTree writes trimmed shas and runs every git call on the throwaway index", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prepared-tree-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "index"), "index bytes");
  const env = {
    GIT_INDEX_FILE: path.join(dir, "throwaway"),
    GITHUB_OUTPUT: path.join(dir, "out"),
  };
  const replies: Record<string, string> = {
    "rev-parse --absolute-git-dir": `${dir}\n`,
    "add -A": "",
    "rev-parse HEAD": "base\n",
    "rev-parse HEAD^{tree}": "base-tree\n",
    "write-tree": "tree\n",
  };
  const calls: string[] = [];
  const options: unknown[] = [];
  const rc = buildSyncPreparedTree(env, {
    cwd: dir,
    spawn: (_command, args, opts) => {
      calls.push(args.join(" "));
      options.push(opts);
      return { status: 0, stdout: replies[args.join(" ")] ?? "", stderr: "" };
    },
  });
  assert.equal(rc, 0);
  assert.deepEqual(calls, Object.keys(replies));
  assert.deepEqual(
    options,
    calls.map(() => ({ cwd: dir, env, encoding: "utf8" })),
  );
  assert.equal(fs.readFileSync(env.GIT_INDEX_FILE, "utf8"), "index bytes");
  assert.equal(
    fs.readFileSync(env.GITHUB_OUTPUT, "utf8"),
    "base-sha=base\nbase-tree=base-tree\ntree=tree\n",
  );
});
