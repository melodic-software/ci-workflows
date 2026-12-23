import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";

import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

test("automation.schema.json compiles in Ajv strict mode, as the standards repository loads it", () => {
  const folder = path.join(findRepoRoot(), "schemas", "v1");
  const read = (name: string) =>
    JSON.parse(fs.readFileSync(path.join(folder, name), "utf8"));
  const root = read("automation.schema.json");
  const ajv = new Ajv2020({ strict: true, validateFormats: false });
  for (const name of fs.readdirSync(folder)) {
    if (name.endsWith(".schema.json") && name !== "automation.schema.json") {
      ajv.addSchema(read(name), name);
    }
  }
  assert.doesNotThrow(
    () => ajv.compile(root),
    "Every standards pull request fails while this schema breaks strict mode. Fix: correct the keyword that the error names, such as a missing type beside properties. Not a fix: turning strict mode off.",
  );
});
