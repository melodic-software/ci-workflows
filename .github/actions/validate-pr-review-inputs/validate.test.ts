import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { validatePrReviewInputs } from "./validate.ts";

const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);

test("validatePrReviewInputs emits base-sha and head-sha on valid inputs", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "validate-pr-inputs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "out");
  fs.writeFileSync(out, "");

  const rc = validatePrReviewInputs(
    { PR_NUMBER: "42", HEAD_SHA, GITHUB_OUTPUT: out },
    {
      spawn: () => ({ status: 0, stdout: `${BASE_SHA}\n`, stderr: "" }),
      writeStderr: () => {},
    },
  );
  assert.equal(rc, 0);
  assert.equal(
    fs.readFileSync(out, "utf8"),
    `base-sha=${BASE_SHA}\nhead-sha=${HEAD_SHA}\n`,
  );
});

test("validatePrReviewInputs rejects invalid pr-number, head-sha, or matching base checkout", () => {
  for (const [env, pattern] of [
    [{ PR_NUMBER: "0", HEAD_SHA }, /positive integer/u],
    [{ PR_NUMBER: "12", HEAD_SHA: "not-a-sha" }, /40-hex commit SHA/u],
    [{ PR_NUMBER: "12", HEAD_SHA: BASE_SHA }, /matches PR head-sha/u],
  ] as const) {
    const stderr: string[] = [];
    const rc = validatePrReviewInputs(env, {
      spawn: () => ({ status: 0, stdout: `${BASE_SHA}\n`, stderr: "" }),
      writeStderr: (c) => stderr.push(c),
    });
    assert.equal(rc, 1);
    assert.match(stderr.join(""), pattern);
  }
});
