import assert from "node:assert/strict";
import test from "node:test";

import { compileAutomationSchema } from "#shared/runtime/automation-schema.fixture.ts";

import { loadConfigStrict } from "./index.ts";

const LINK = "https://example.invalid/evidence";
const REASON = `outside-limit: the repository's own step runs it: ${LINK}`;
const off = (reason: unknown) => ({ enabled: false, reason });

const asCheck = (value: unknown) => ({
  schemaVersion: 1,
  checks: { runChecks: { typos: value } },
});
const asTool = (value: unknown) => ({
  schemaVersion: 1,
  checks: { staticAnalysis: { tools: { knip: value } } },
});

const validate = compileAutomationSchema();

for (const reason of [
  REASON,
  `false-positive: the files hold only test data: ${LINK}`,
  `owner-keep: the owner wants it off: ${LINK}`,
]) {
  test(`a check and a tool that are off accept "${reason}"`, () => {
    for (const config of [asCheck(off(reason)), asTool(off(reason))]) {
      assert.equal(validate(config), true, JSON.stringify(validate.errors));
    }
    assert.equal(loadConfigStrict(asCheck(off(reason))).checks.runChecks?.typos, false);
    assert.deepEqual(
      loadConfigStrict(asTool(off(reason))).checks.staticAnalysis?.tools?.knip,
      off(reason),
    );
  });
}

test("text left in angle brackets is no reason, also with a link", () => {
  const withWhy = (why: string) => off(`outside-limit: ${why}`);
  const configsOf = (why: string) => [asCheck(withWhy(why)), asTool(withWhy(why))];
  for (const why of [
    `<why>: ${LINK}`,
    `< why >: ${LINK}`,
    `<why> (${LINK})`,
    `<why> - ${LINK}`,
    `<why> <${LINK}>`,
    `<why>: <link to the evidence>: ${LINK}`,
    `<why>: ${LINK} ${LINK}`,
  ]) {
    for (const config of configsOf(why)) {
      assert.throws(
        () => loadConfigStrict(config),
        /reason: .* Not a fix: text left in angle brackets/u,
        why,
      );
    }
  }
  for (const why of [
    `<br> stays allowed: ${LINK}`,
    `a List<string> is meant: ${LINK}`,
    `the host fixes the name: <${LINK}>`,
  ]) {
    for (const config of configsOf(why)) {
      assert.equal(validate(config), true, why);
      assert.doesNotThrow(() => loadConfigStrict(config), why);
    }
  }
});

test("the older form without a reason still loads", () => {
  for (const config of [asCheck(false), asTool({ enabled: false })]) {
    assert.equal(validate(config), true);
    assert.doesNotThrow(() => loadConfigStrict(config));
  }
});

const REJECTED: readonly (readonly [string, object, RegExp])[] = [
  ["no category", off(`not needed here: ${LINK}`), /outside-limit/u],
  ["another category", off(`too-slow: it takes long: ${LINK}`), /owner-keep/u],
  ["no link", off("outside-limit: another step runs it"), /link/u],
  ["only a link", off(`outside-limit: ${LINK}`), /link/u],
  ["a reason that is not text", off(1), /link/u],
  ["a reason on a check that runs", { enabled: true, reason: REASON }, /./u],
  ["a reason without a switch", { reason: REASON }, /./u],
];

for (const [name, value, message] of REJECTED) {
  test(`the schema and the loader both reject ${name}`, () => {
    for (const config of [asCheck(value), asTool(value)]) {
      assert.equal(validate(config), false);
      assert.throws(() => loadConfigStrict(config), message);
    }
  });
}

test("the switch of a check takes no other key and no missing reason", () => {
  for (const value of [{ ...off(REASON), mode: "auto" }, { enabled: false }]) {
    assert.equal(validate(asCheck(value)), false);
    assert.throws(() => loadConfigStrict(asCheck(value)), /runChecks\.typos/u);
  }
});

test("a static-analysis tool keeps its reason beside its other settings only", () => {
  const config = {
    schemaVersion: 1,
    checks: { runChecks: { knip: off(REASON) } },
  };
  assert.equal(validate(config), false);
  assert.throws(() => loadConfigStrict(config), /checks\.staticAnalysis\.tools/u);
});
