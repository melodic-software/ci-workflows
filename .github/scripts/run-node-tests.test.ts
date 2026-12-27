import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildNodeTestArgs,
  DEFAULT_MAX_TEST_CONCURRENCY,
  resolveBoundedConcurrency,
  resolveNodeTestConcurrency,
} from "./run-node-tests.ts";
import { resolveShellTestConcurrency, runShellTests } from "./run-shell-tests.ts";
import { makeTemporaryDirectory } from "./temporary-directories.cjs";

const RUN_NODE_TESTS = fileURLToPath(new URL("./run-node-tests.ts", import.meta.url));

test("resolveBoundedConcurrency caps default parallelism at 4 and honors lower CPU counts", () => {
  assert.equal(DEFAULT_MAX_TEST_CONCURRENCY, 4);
  assert.equal(
    resolveBoundedConcurrency({ envVar: "TEST_JOBS", env: {}, availableParallelism: 24 }),
    4,
  );
  assert.equal(
    resolveBoundedConcurrency({ envVar: "TEST_JOBS", env: {}, availableParallelism: 4 }),
    4,
  );
  assert.equal(
    resolveBoundedConcurrency({ envVar: "TEST_JOBS", env: {}, availableParallelism: 2 }),
    2,
  );
  assert.equal(
    resolveBoundedConcurrency({ envVar: "TEST_JOBS", env: {}, availableParallelism: 1 }),
    1,
  );
  assert.equal(
    resolveBoundedConcurrency({ envVar: "TEST_JOBS", env: {}, availableParallelism: 0 }),
    1,
  );
});

test("resolveBoundedConcurrency honors valid positive integer env overrides", () => {
  assert.equal(
    resolveBoundedConcurrency({
      envVar: "TEST_JOBS",
      env: { TEST_JOBS: "1" },
      availableParallelism: 24,
    }),
    1,
  );
  assert.equal(
    resolveBoundedConcurrency({
      envVar: "TEST_JOBS",
      env: { TEST_JOBS: " 6 " },
      availableParallelism: 24,
    }),
    6,
  );
  assert.equal(resolveNodeTestConcurrency({ NODE_TEST_CONCURRENCY: "3" }, 24), 3);
  assert.equal(resolveShellTestConcurrency({ CI_SHELL_JOBS: "2" }, 24), 2);
});

test("resolveBoundedConcurrency rejects invalid non-empty env overrides", () => {
  for (const invalid of ["0", "-1", "abc", "2.5", "4px", "1e2"]) {
    assert.throws(
      () => resolveBoundedConcurrency({ envVar: "TEST_JOBS", env: { TEST_JOBS: invalid } }),
      /Invalid TEST_JOBS value/u,
      invalid,
    );
  }
});

test("buildNodeTestArgs passes --test-concurrency before test patterns", () => {
  assert.deepEqual(
    buildNodeTestArgs(["a.test.ts", "b.test.ts"], { env: {}, availableParallelism: 16 }),
    ["--test", "--test-concurrency=4", "a.test.ts", "b.test.ts"],
  );
  assert.deepEqual(
    buildNodeTestArgs(["a.test.ts"], {
      env: { NODE_TEST_CONCURRENCY: "2" },
      availableParallelism: 16,
    }),
    ["--test", "--test-concurrency=2", "a.test.ts"],
  );
});

test("run-node-tests CLI forwards pass/fail status and rejects invalid NODE_TEST_CONCURRENCY", () => {
  const dir = makeTemporaryDirectory("run-node-tests-");
  const passFile = path.join(dir, "pass.test.mjs");
  const failFile = path.join(dir, "fail.test.mjs");
  fs.writeFileSync(passFile, 'import { test } from "node:test"; test("ok", () => {});\n');
  fs.writeFileSync(
    failFile,
    'import { test } from "node:test"; test("fail", () => { throw new Error("boom"); });\n',
  );
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  const ok = spawnSync(process.execPath, [RUN_NODE_TESTS, passFile], {
    env: { ...childEnv, NODE_TEST_CONCURRENCY: "2" },
    encoding: "utf8",
  });
  assert.equal(ok.status, 0, ok.stderr);

  const failed = spawnSync(process.execPath, [RUN_NODE_TESTS, failFile], {
    env: { ...childEnv, NODE_TEST_CONCURRENCY: "2" },
    encoding: "utf8",
  });
  assert.equal(failed.status, 1);

  const invalid = spawnSync(process.execPath, [RUN_NODE_TESTS, passFile], {
    env: { ...childEnv, NODE_TEST_CONCURRENCY: "0" },
    encoding: "utf8",
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid NODE_TEST_CONCURRENCY/u);
});

test("runShellTests enforces bounded peak worker concurrency", async () => {
  const rootDir = makeTemporaryDirectory("shell-concurrency-");
  const scriptsDir = path.join(rootDir, ".github", "scripts");
  const activeDir = path.join(rootDir, "active");
  const peakFile = path.join(rootDir, "peak.log");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(activeDir, { recursive: true });

  const files: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const rel = `.github/scripts/case-${String(i)}.test.sh`;
    files.push(rel);
    fs.writeFileSync(
      path.join(rootDir, rel),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `marker="${activeDir}/job-${String(i)}"`,
        ': >"$marker"',
        `count=$(find "${activeDir}" -mindepth 1 -maxdepth 1 | wc -l)`,
        `printf '%s\\n' "$count" >>"${peakFile}"`,
        "sleep 0.05",
        'rm -f "$marker"',
      ].join("\n"),
      { mode: 0o755 },
    );
  }

  const seen: string[] = [];
  const failed = await runShellTests(
    rootDir,
    files,
    (result) => {
      seen.push(result.file);
    },
    { concurrency: 2 },
  );
  assert.deepEqual(failed, []);
  assert.equal(seen.length, files.length);
  const samples = fs
    .readFileSync(peakFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => Number.parseInt(line.trim(), 10));
  const peak = Math.max(...samples);
  assert.ok(peak <= 2, `expected peak concurrency <= 2, observed ${String(peak)}`);
  assert.ok(peak >= 1, `expected peak concurrency >= 1, observed ${String(peak)}`);
});
