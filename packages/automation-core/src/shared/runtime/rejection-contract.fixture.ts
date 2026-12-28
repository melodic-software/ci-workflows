import assert from "node:assert/strict";

import { parseAutomationConfig } from "#shared/configuration/index.ts";

export function rejectionsFor(config: Readonly<Record<string, unknown>>): string[] {
  const outcome = parseAutomationConfig({ schemaVersion: 1, ...config });
  assert.equal(outcome.ok, false);
  return outcome.rejections.map(({ path, message, code }) => `${path} | ${message} | ${code}`);
}
