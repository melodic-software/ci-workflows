import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Ajv } from "ajv";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const COPIES = [
  "packages/automation-core/src/capabilities/pull-request-review/spec-verify.schema.json",
  "packages/factory-core/src/slices/pr-pipeline/spec-verify.schema.json",
];
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

const CRITERION = {
  criterion: "Schema rejects missing evidence",
  status: "pass",
  proof_command: "node --test spec-verify-schema.test.ts",
  exit_code: 0,
  evidence: "1 passed, 0 failed",
};
const artifact = (verdict: string, criteria: readonly object[]) => ({
  verdict,
  head_sha: "0123456789abcdef0123456789abcdef01234567",
  summary: "Acceptance criteria checked.",
  criteria_checked: criteria,
});

test("both engines have the same spec-verify output schema", () => {
  const [automation, factory] = COPIES.map(read);
  assert.equal(factory, automation);
});

test("a spec-verify pass needs every criterion to pass with exit code 0 and proof", () => {
  for (const file of COPIES) {
    const validate = new Ajv({ strict: true }).compile(JSON.parse(read(file)));
    const failed = { ...CRITERION, status: "fail", exit_code: 1 };
    for (const [name, document, expected] of [
      ["pass with exit code 0", artifact("pass", [CRITERION]), true],
      ["fail with exit code 1", artifact("fail", [failed]), true],
      [
        "fail with blank evidence",
        artifact("fail", [{ ...failed, evidence: " " }]),
        false,
      ],
      [
        "fail with a blank proof command",
        artifact("fail", [{ ...failed, proof_command: " " }]),
        false,
      ],
      ["skip with no criteria", artifact("skip", []), true],
      ["pass with no criteria", artifact("pass", []), false],
      [
        "pass with exit code 1",
        artifact("pass", [{ ...CRITERION, exit_code: 1 }]),
        false,
      ],
      [
        "pass where only the second criterion exits 1",
        artifact("pass", [CRITERION, { ...CRITERION, exit_code: 1 }]),
        false,
      ],
      [
        "pass with a failed criterion",
        artifact("pass", [{ ...CRITERION, status: "fail" }]),
        false,
      ],
      [
        "pass with blank evidence",
        artifact("pass", [{ ...CRITERION, evidence: "   " }]),
        false,
      ],
      [
        "pass with a blank proof command",
        artifact("pass", [{ ...CRITERION, proof_command: " " }]),
        false,
      ],
    ] as const) {
      assert.equal(validate(document), expected, `${file}: ${name}`);
    }
  }
});
