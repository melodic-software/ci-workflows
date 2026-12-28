import assert from "node:assert/strict";

import { loadConfigStrict } from "#shared/configuration/index.ts";
import { compileAutomationSchema } from "#shared/runtime/automation-schema.fixture.ts";

const validate = compileAutomationSchema();

function assertConfigRejected(section: Readonly<Record<string, unknown>>, pattern: RegExp): void {
  assert.throws(() => loadConfigStrict({ schemaVersion: 1, ...section }), pattern);
}

export { assertConfigRejected, validate };
