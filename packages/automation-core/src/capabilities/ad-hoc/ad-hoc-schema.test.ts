import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { Ajv } from "ajv";

import { readOutputSchema } from "#shared/runtime/index.ts";

const schema = readOutputSchema(path.join(import.meta.dirname, "ad-hoc.schema.json"));

const TITLE = "fix(parser)!: reject duplicate keys";
const OUTPUT = {
  capability: "custom",
  mode: "draft-pr",
  status: "changes-proposed",
  summary: "Reject duplicate keys.",
  changes: [],
  findings: [],
  files_changed: ["parser.ts"],
  checks: [{ command: "npm test", result: "passed", detail: "" }],
  remaining_work: [],
  risk: null,
  harness_problems: [],
};

test("the schema that the agent gets asks for the subject of a harness problem", () => {
  const validate = new Ajv().compile(schema);
  const problem = { category: "timeout", subject: "npm test", summary: "stopped" };
  assert.ok(validate({ ...OUTPUT, harness_problems: [problem] }), JSON.stringify(validate.errors));
  assert.equal(
    validate({ ...OUTPUT, harness_problems: [{ ...problem, subject: undefined }] }),
    false,
  );
});

test("the schema allows results without a title and with one that is too long to use", () => {
  const validate = new Ajv().compile(schema);
  assert.ok(validate(OUTPUT));
  for (const pr_title of [TITLE, TITLE.repeat(10)]) {
    assert.ok(validate({ ...OUTPUT, pr_title }), JSON.stringify(validate.errors));
  }
});

test("the schema asks every agent for its risk, whole or none", () => {
  const validate = new Ajv({ allowUnionTypes: true }).compile(schema);
  const risk = { door: "two-way", rollback: "Revert.", blast_radius: "CI", loosened_checks: [] };
  assert.ok(validate({ ...OUTPUT, risk }), JSON.stringify(validate.errors));
  for (const broken of [undefined, {}, { ...risk, rollback: "" }, { ...risk, door: "unknown" }]) {
    assert.equal(validate({ ...OUTPUT, risk: broken }), false);
  }
});
