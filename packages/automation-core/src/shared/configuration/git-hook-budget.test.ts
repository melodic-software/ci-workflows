import assert from "node:assert/strict";
import test from "node:test";

import {
  messagesFor,
  rejectedPaths,
  VERSION_1,
  validate,
} from "#shared/runtime/schema-agreement.fixture.ts";

import { loadConfig } from "./index.ts";

const withBudget = (gitHookBudgetMs: unknown) => ({ ...VERSION_1, checks: { gitHookBudgetMs } });

for (const budget of [
  { "pre-commit": 1 },
  { "pre-push": 8000 },
  { "pre-commit": 2000, "pre-push": 8000 },
]) {
  test(`checks.gitHookBudgetMs takes ${JSON.stringify(budget)} and adds no default`, () => {
    const document = withBudget(budget);
    assert.equal(validate(document), true, JSON.stringify(validate.errors));
    assert.deepEqual(loadConfig({ raw: document }).checks.gitHookBudgetMs, budget);
  });
}

test("checks without gitHookBudgetMs is valid and resolves to no budget", () => {
  const document = { ...VERSION_1, checks: {} };
  assert.equal(validate(document), true, JSON.stringify(validate.errors));
  assert.equal("gitHookBudgetMs" in loadConfig({ raw: document }).checks, false);
});

for (const hook of ["pre-commit", "pre-push"]) {
  for (const value of [0, 1.5, "3000"]) {
    test(`checks.gitHookBudgetMs refuses ${JSON.stringify(value)} for ${hook}`, () => {
      const document = withBudget({ [hook]: value });
      assert.equal(validate(document), false);
      assert.deepEqual(rejectedPaths(document), [`checks.gitHookBudgetMs.${hook}`]);
      assert.match(messagesFor(document).join("\n"), /a whole number of 1 or more/u);
    });
  }
}

test("checks.gitHookBudgetMs refuses a plain number, which would not say which hook it is for", () => {
  assert.equal(validate(withBudget(3000)), false);
  assert.deepEqual(rejectedPaths(withBudget(3000)), ["checks.gitHookBudgetMs"]);
});

test("checks.gitHookBudgetMs refuses an unknown hook by name", () => {
  const document = withBudget({ "commit-msg": 3000 });
  assert.equal(validate(document), false);
  assert.deepEqual(rejectedPaths(document), ["checks.gitHookBudgetMs.commit-msg"]);
  assert.match(messagesFor(document).join("\n"), /Unknown Git hook "commit-msg"/u);
});
