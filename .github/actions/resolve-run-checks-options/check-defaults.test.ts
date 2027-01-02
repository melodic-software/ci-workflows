import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { STANDARDS_ROOT } from "#scripts/standards-checkout-fixture.cjs";

import { CHECK_TOGGLES, readCheckDefaults, togglesWithoutDefault } from "./check-defaults.ts";
import { CHECK_DEFAULTS_FIXTURE } from "./check-defaults-fixture.ts";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "check-defaults-"));
test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

const file = path.join(directory, "components/check-defaults/check-defaults.json");
fs.mkdirSync(path.dirname(file), { recursive: true });
const readText = (text: string) => {
  fs.writeFileSync(file, text);
  return readCheckDefaults(directory);
};
const validDefaults = () => ({
  staticAnalysis: { ...CHECK_DEFAULTS_FIXTURE.staticAnalysis },
  runChecks: { ...CHECK_DEFAULTS_FIXTURE.runChecks },
});

test("the resolver accepts the file of standards", () => {
  assert.doesNotThrow(() => readCheckDefaults(STANDARDS_ROOT));
});

test("a toggle that the file does not have yet, or no longer has, is reported without stopping the run", () => {
  for (const toggle of CHECK_TOGGLES) {
    const defaults = validDefaults();
    delete defaults.runChecks[toggle];
    assert.deepEqual(togglesWithoutDefault(readText(JSON.stringify(defaults))), [toggle]);
  }
  assert.deepEqual(togglesWithoutDefault(readText(JSON.stringify(validDefaults()))), []);
});

test("keys that only the Git hooks and their timing read do not stop the run", () => {
  for (const timing of ["performanceRegression", "commandTiming"]) {
    const defaults = { ...validDefaults(), gitHookBudgetMs: 1, [timing]: { pairs: 1 } };
    assert.deepEqual(readText(JSON.stringify(defaults)), defaults);
  }
});

test("a missing file stops the run and says how to restore it", () => {
  const withoutFile = path.join(directory, "without-file");
  assert.throws(
    () => readCheckDefaults(withoutFile),
    ({ message }: Error) => message.includes(withoutFile) && /Fix: .* Not a fix: /u.test(message),
  );
});

test("a run without a standards checkout stops and says where the path comes from", () => {
  for (const standardsRoot of ["", " "]) {
    assert.throws(
      () => readCheckDefaults(standardsRoot),
      /STANDARDS_DIR names no checkout .* Fix: .*download-standards.* Not a fix: /u,
    );
  }
});

for (const [name, change, problem] of [
  [
    "an unknown toggle",
    ({ runChecks }) => Object.assign(runChecks, { added: true }),
    "runChecks.added is not a key that check-defaults.ts knows",
  ],
  [
    "a toggle that is not a boolean",
    ({ runChecks }) => Object.assign(runChecks, { typos: "true" }),
    "runChecks.typos must be true or false",
  ],
  [
    "an unknown section",
    (defaults) => Object.assign(defaults, { ratchets: {} }),
    "ratchets is not a key that check-defaults.ts knows",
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
    "staticAnalysis.mode must be advisory, auto, enforcing",
  ],
  [
    "a mode for an unknown tool",
    ({ staticAnalysis }) => Object.assign(staticAnalysis, { tools: { eslint: { mode: "auto" } } }),
    "staticAnalysis.tools.eslint is not a key that check-defaults.ts knows",
  ],
  [
    "a tool without a valid mode",
    ({ staticAnalysis }) => Object.assign(staticAnalysis, { tools: { biome: "auto" } }),
    "staticAnalysis.tools.biome.mode must be advisory, auto, enforcing",
  ],
] satisfies [string, (defaults: ReturnType<typeof validDefaults>) => unknown, string][]) {
  test(`${name} stops the run and names the file, the key and the fix`, () => {
    const defaults = validDefaults();
    change(defaults);
    assert.throws(
      () => readText(JSON.stringify(defaults)),
      ({ message }: Error) =>
        message.startsWith(`${file}: ${problem}. Fix: `) && message.includes("Not a fix: "),
    );
  });
}

test("a file that is not a JSON object stops the run", () => {
  assert.throws(() => readText("{"), /: it is not valid JSON: /u);
  assert.throws(() => readText("[]"), /: it is not a JSON object\. /u);
});
