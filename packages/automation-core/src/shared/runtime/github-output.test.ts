import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  appendGithubOutputRaw,
  formatGithubOutputEntry,
  formatGithubOutputs,
  writeGithubOutputs,
} from "./github-output.ts";

test("formatGithubOutputEntry formats single-line and multiline values safely", () => {
  assert.equal(formatGithubOutputEntry("status", "ok"), "status=ok\n");
  const multi = formatGithubOutputEntry("summary", "line 1\nline 2");
  assert.match(
    multi,
    /^summary<<EOF_[0-9a-f]{32}\nline 1\nline 2\nEOF_[0-9a-f]{32}\n$/u,
  );
  assert.throws(() => formatGithubOutputEntry("bad\nkey", "v"));
  assert.throws(() => formatGithubOutputEntry("bad=key", "v"));
  assert.throws(() => formatGithubOutputEntry("", "v"));
});

test("writeGithubOutputs appends formatted outputs and skips undefined keys", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gh-output-test-"));
  const file = path.join(dir, "github-output.txt");
  try {
    writeGithubOutputs(
      {
        single: "abc",
        num: 42,
        flag: true,
        skipped: undefined,
        body: "a\nb",
      },
      file,
    );
    const written = readFileSync(file, "utf8");
    assert.match(written, /^single=abc\nnum=42\nflag=true\nbody<<EOF_/u);
    assert.equal(written.includes("skipped"), false);
    assert.equal(formatGithubOutputs({ a: "1", b: undefined }), "a=1\n");
    appendGithubOutputRaw("extra=yes\n", file);
    assert.match(readFileSync(file, "utf8"), /extra=yes\n$/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
