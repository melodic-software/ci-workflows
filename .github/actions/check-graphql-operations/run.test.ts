import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  assert.deepEqual(stagedFiles, ["check.cjs", "package-lock.json", "package.json"]);
  assert.deepEqual(
    calls.map(({ command }) => command),
    ["npm", "bash", "node"],
  );
  const workDir = path.dirname(calls[2]?.args[0] ?? "");
  assert.deepEqual(calls[2]?.args.slice(1), [
    "--root",
    "/caller",
    "--schema",
    path.join(workDir, "schema.graphql"),
    "--allowlist",
    ".github/graphql-allowlist.txt",
    ".github",
    "src/api",
    "scripts",
  ]);
});

for (const [name, curl, reason] of [
  ["has another checksum", 'printf "type Query" >"$out"', /has the SHA-256 [0-9a-f]{64}, not/u],
  ["cannot be downloaded", "echo 'curl: (22) 404' >&2; exit 22", /curl: \(22\) 404/u],
] as const) {
  test(`a schema that ${name} stops the check before it reads an operation`, (t) => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gql-run-schema-"));
    t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(tempRoot, "curl"),
      `#!/usr/bin/env bash
while (($#)); do [[ "$1" == --output ]] && out="$2"; shift; done
${curl}
`,
      { mode: 0o755 },
    );
    const commands: string[] = [];
    let log = "";
    const status = runCheckGraphqlOperations(
      {
        ...process.env,
        RUNNER_TEMP: tempRoot,
        PATH: `${tempRoot}${path.delimiter}${process.env.PATH ?? ""}`,
      },
      {
        spawn: (command, args, { env }) => {
          commands.push(command);
          if (command !== "bash") return { status: 0 };
          const run = spawnSync(command, args, { env, encoding: "utf8" });
          log = run.stderr;
          return run;
        },
      },
    );
    assert.equal(status, 1);
    assert.deepEqual(commands, ["npm", "bash"]);
    assert.match(log, reason);
  });
}
