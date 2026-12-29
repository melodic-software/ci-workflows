import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildSyncMatrix } from "./build.ts";

test("buildSyncMatrix computes filtered matrix and sorted full-manifest expected-repositories", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "build-sync-matrix-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "out");
  fs.writeFileSync(out, "");

  const calls: Array<readonly string[]> = [];
  const rc = buildSyncMatrix(
    {
      MANIFEST: "distribution/sync-manifest.yml",
      TARGETS: "melodic-software/b",
      GITHUB_OUTPUT: out,
    },
    {
      spawn: (command, args) => {
        calls.push([command, ...args]);
        if (args.includes("--targets")) {
          return {
            status: 0,
            stdout: '{"include":[{"repo":"melodic-software/b"}]}\n',
            stderr: "",
          };
        }
        return {
          status: 0,
          stdout: '{"include":[{"repo":"melodic-software/b"},{"repo":"melodic-software/a"}]}\n',
          stderr: "",
        };
      },
      writeStderr: () => {},
    },
  );

  assert.equal(rc, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.includes("--targets"), false);
  const text = fs.readFileSync(out, "utf8");
  assert.match(text, /^expected-repositories=\["melodic-software\/a","melodic-software\/b"\]$/mu);
  assert.match(text, /^target-count=1$/mu);
});

test("buildSyncMatrix rejects empty or duplicate full manifests", () => {
  for (const [stdout, pattern] of [
    ['{"include":[]}\n', /no targets/u],
    ['{"include":[{"repo":"a/b"},{"repo":"a/b"}]}\n', /duplicate targets/u],
  ] as const) {
    const stderr: string[] = [];
    const rc = buildSyncMatrix(
      { MANIFEST: "m.yml", TARGETS: "" },
      {
        spawn: () => ({ status: 0, stdout, stderr: "" }),
        writeStderr: (c) => stderr.push(c),
      },
    );
    assert.equal(rc, 1);
    assert.match(stderr.join(""), pattern);
  }
});

test("buildSyncMatrix passes on a failure of either call", () => {
  const ok = { status: 0, stdout: '{"include":[{"repo":"a/b"}]}', stderr: "" };
  const failed = { status: 3, stdout: "", stderr: "broken" };
  const killed = { status: null, stdout: "", stderr: "" };
  for (const [results, code, message] of [
    [[failed], 3, "broken"],
    [[killed], 1, ""],
    [[ok, failed], 3, "broken"],
    [[ok, killed], 1, ""],
    [[ok, { ...ok, stdout: '{"include":[{}]}' }], 1, "manifest entry missing repo\n"],
    [[{ ...ok, stdout: "{}" }, ok], 1, "filtered matrix is missing an include array\n"],
  ] as const) {
    const stderr: string[] = [];
    const left = [...results];
    const spawn = () => left.shift() ?? ok;
    const writeStderr = (chunk: string) => stderr.push(chunk);
    assert.equal(buildSyncMatrix({}, { spawn, writeStderr }), code);
    assert.equal(stderr.join(""), message);
  }
});
