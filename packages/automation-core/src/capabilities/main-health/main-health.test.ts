import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { MainLanding } from "./index.ts";

const vectors: { name: string; input: MainLanding; landing: string; health: string }[] = JSON.parse(
  readFileSync(new URL("./fixtures/main-health-vectors.json", import.meta.url), "utf8"),
);

for (const { name, input, landing, health } of vectors) {
  test(`main health is byte-stable for ${name}`, async () => {
    const { classifyMainLanding, classifyMainHealth } = await import("./index.ts");
    const snapshot = JSON.stringify(input);
    for (const runs of [input.runs, input.runs.toReversed(), [...input.runs, ...input.runs]]) {
      const evidence = { ...input, runs };
      const actual = {
        landing: classifyMainLanding(evidence),
        health: classifyMainHealth(evidence),
      };
      assert.equal(JSON.stringify(actual), JSON.stringify({ landing, health }));
    }
    assert.equal(JSON.stringify(input), snapshot);
  });
}
