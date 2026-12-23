import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { CHECK_TOGGLES, readCheckDefaults } from "./check-defaults.ts";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "check-defaults-"));
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

const file = path.join(directory, "check-defaults.json");
const readText = (text: string) => {
  fs.writeFileSync(file, text);
  return readCheckDefaults(file);
};
const validDefaults = () => ({
  staticAnalysis: { mode: "enforcing" } as Record<string, unknown>,
  runChecks: Object.fromEntries(
    CHECK_TOGGLES.map((toggle): [string, unknown] => [toggle, true]),
  ),
});

test("the synced file has exactly the keys that the resolver reads", () => {
  assert.doesNotThrow(() => readCheckDefaults());
});

test("a missing file stops the run and says how to restore it", () => {
  const missing = path.join(directory, "missing.json");
  assert.throws(
    () => readCheckDefaults(missing),
    ({ message }: Error) =>
      message.includes(missing) && /Fix: .* Not a fix: /u.test(message),
  );
});

for (const [name, change, problem] of [
  [
    "an unknown toggle",
    ({ runChecks }) => Object.assign(runChecks, { added: true }),
    "runChecks.added is not a key that resolve.ts knows",
  ],
  [
    "a missing toggle",
    ({ runChecks }) => delete runChecks.typos,
    "runChecks.typos is missing",
  ],
  [
    "a toggle that is not a boolean",
    ({ runChecks }) => Object.assign(runChecks, { typos: "true" }),
    "runChecks.typos must be true or false",
  ],
  [
    "an unknown section",
    (defaults) => Object.assign(defaults, { ratchets: {} }),
    "ratchets is not a key that resolve.ts knows",
  ],
  [
    "a missing section",
    (defaults) => Object.assign(defaults, { staticAnalysis: undefined }),
    "staticAnalysis and runChecks must both be objects",
  ],
  [
    "an unknown mode",
    ({ staticAnalysis }) => Object.assign(staticAnalysis, { mode: "strict" }),
    "staticAnalysis.mode must be advisory, auto, enforcing",
  ],
  [
    "a missing mode",
    ({ staticAnalysis }) => delete staticAnalysis.mode,
    "staticAnalysis.mode is missing",
  ],
] satisfies [
  string,
  (defaults: ReturnType<typeof validDefaults>) => unknown,
  string,
][]) {
  test(`${name} stops the run and names the file, the key and the fix`, () => {
    const defaults = validDefaults();
    change(defaults);
    assert.throws(
      () => readText(JSON.stringify(defaults)),
      ({ message }: Error) =>
        message.startsWith(`${file}: ${problem}. Fix: `) &&
        message.includes("Not a fix: "),
    );
  });
}

test("a file that is not a JSON object stops the run", () => {
  assert.throws(() => readText("{"), /: it is not valid JSON: /u);
  assert.throws(() => readText("[]"), /: it is not a JSON object\. /u);
});
