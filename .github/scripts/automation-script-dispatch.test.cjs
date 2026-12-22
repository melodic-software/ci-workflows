"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");

const DISPATCH = pathToFileURL(
  path.join(__dirname, "../actions/run-automation-script/dispatch.mjs"),
).href;

test("every operation id reaches the function that serves it", async () => {
  const { OPERATIONS, dispatchAutomationScript } = await import(DISPATCH);
  const reached = new Error("the operation read its runtime");
  const runtime = new Proxy(
    {},
    {
      get(_, key) {
        if (key === "then") return undefined;
        throw reached;
      },
    },
  );
  const ids = Object.keys(OPERATIONS);
  const outcomes = await Promise.all(
    ids.map(async (id) => {
      try {
        await dispatchAutomationScript(id, runtime);
        return `${id}: returned`;
      } catch (error) {
        return error === reached ? id : `${id}: ${error.message}`;
      }
    }),
  );
  assert.ok(ids.includes("unblock:stage-publish"));
  assert.deepEqual(outcomes, ids);
});

test("an unknown or inherited operation id is refused by name", async () => {
  const { dispatchAutomationScript } = await import(DISPATCH);
  await assert.rejects(dispatchAutomationScript(" toString ", {}), {
    message: "Unsupported automation github-script operation: toString",
  });
  await assert.rejects(dispatchAutomationScript(undefined, {}), {
    message: "Unsupported automation github-script operation: ",
  });
});
