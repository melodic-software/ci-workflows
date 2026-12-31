import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { readOutputSchema } from "./output-schema.ts";

test("an output schema can refer only to files inside the package", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "output-schema-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shared = path.resolve(import.meta.dirname, "../telemetry/harness-problems.schema.json");
  const outside = path.join(dir, "outside.json");
  fs.writeFileSync(outside, '{"type":"array"}');
  const read = ($ref: string) => {
    const schemaPath = path.join(dir, "output.schema.json");
    fs.writeFileSync(schemaPath, JSON.stringify({ properties: { problems: { $ref } } }));
    return readOutputSchema(schemaPath).properties as { problems: { type: string } };
  };
  assert.equal(read(path.relative(dir, shared)).problems.type, "array");
  for (const ref of [outside, "outside.json", `../${path.basename(dir)}/outside.json`]) {
    assert.throws(() => read(ref), /leaves the automation-core package/u, ref);
  }
});
