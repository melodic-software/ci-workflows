import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { main, unpackTelemetryPayload } from "./unpack.ts";

test("unpackTelemetryPayload extracts known telemetry keys and normalizes missing values", () => {
  const out = unpackTelemetryPayload(
    JSON.stringify({
      "task-name": "code-review",
      turns: 5,
      "cost-usd": 0.12,
      ignored: "x",
    }),
  );
  assert.equal(out["task-name"], "code-review");
  assert.equal(out.turns, "5");
  assert.equal(out["cost-usd"], "0.12");
  assert.equal(out.provider, "");
  assert.equal(Object.hasOwn(out, "ignored"), false);
});

test("unpackTelemetryPayload rejects non-object JSON", () => {
  assert.throws(
    () => unpackTelemetryPayload("[]"),
    /payload-json must be a JSON object/u,
  );
});

test("main writes unpacked telemetry fields to GITHUB_OUTPUT", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pat-test-"));
  try {
    const outFile = path.join(dir, "out");
    fs.writeFileSync(outFile, "");
    assert.equal(
      main({
        GITHUB_OUTPUT: outFile,
        TELEMETRY_PAYLOAD_JSON: JSON.stringify({
          capability: "work-implementation",
          "task-result": "success",
        }),
      }),
      0,
    );
    const written = fs.readFileSync(outFile, "utf8");
    assert.match(written, /^capability=work-implementation$/mu);
    assert.match(written, /^task-result=success$/mu);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
