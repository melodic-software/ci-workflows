import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { resolveShellTestConcurrency, runShellTests } from "./run-shell-tests.ts";
import { makeTemporaryDirectory } from "./temporary-directories.cjs";

test("resolveShellTestConcurrency caps default parallelism at 4 and honors lower CPU counts", () => {
  assert.equal(resolveShellTestConcurrency({}, 24), 4);
  assert.equal(resolveShellTestConcurrency({}, 4), 4);
  assert.equal(resolveShellTestConcurrency({}, 2), 2);
  assert.equal(resolveShellTestConcurrency({}, 1), 1);
  assert.equal(resolveShellTestConcurrency({}, 0), 1);
});

test("resolveShellTestConcurrency honors valid positive integer CI_SHELL_JOBS overrides", () => {
  assert.equal(resolveShellTestConcurrency({ CI_SHELL_JOBS: "1" }, 24), 1);
  assert.equal(resolveShellTestConcurrency({ CI_SHELL_JOBS: " 6 " }, 24), 6);
  assert.equal(resolveShellTestConcurrency({ CI_SHELL_JOBS: "2" }, 24), 2);
});

test("resolveShellTestConcurrency rejects invalid non-empty CI_SHELL_JOBS overrides", () => {
  for (const invalid of ["0", "-1", "abc", "2.5", "4px", "1e2"]) {
    assert.throws(
      () => resolveShellTestConcurrency({ CI_SHELL_JOBS: invalid }, 24),
      /Invalid CI_SHELL_JOBS value/u,
      invalid,
    );
  }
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

test("a shell test does not see the standards checkout of the caller, where no test may download to", async (t) => {
  const rootDir = makeTemporaryDirectory("shell-standards-");
  fs.writeFileSync(path.join(rootDir, "case.test.sh"), '[[ -z "$STANDARDS_DIR" ]]\n');
  const before = process.env.STANDARDS_DIR;
  t.after(() => {
    if (before === undefined) delete process.env.STANDARDS_DIR;
    else process.env.STANDARDS_DIR = before;
  });
  process.env.STANDARDS_DIR = rootDir;
  assert.deepEqual(await runShellTests(rootDir, ["case.test.sh"], () => {}), []);
});

test("a shell test cannot write to the summary, outputs, variables and path of the run", async (t) => {
  const rootDir = makeTemporaryDirectory("shell-files-of-the-run-");
  const names = ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_PATH", "GITHUB_STEP_SUMMARY"];
  const writes = names.map((name) => `echo planted >>"$${name}"`);
  fs.writeFileSync(path.join(rootDir, "case.test.sh"), `${writes.join(" &&\n")}\n`);
  const before = { ...process.env };
  t.after(() => {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
  for (const name of names) process.env[name] = path.join(rootDir, name);
  assert.deepEqual(await runShellTests(rootDir, ["case.test.sh"], () => {}), []);
  assert.deepEqual(fs.readdirSync(rootDir), ["case.test.sh"]);
});
