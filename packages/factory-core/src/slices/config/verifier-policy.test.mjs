import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ConfigValidationError,
  loadConfig,
  promoteStaleVerifiers,
} from "./index.mjs";

test("loadConfig promoteStaleVerifiers auto-promotes weaker verifiers upward while strict mode still rejects", () => {
  const staleJson = JSON.stringify({
    schemaVersion: 1,
    routing: {
      stages: {
        work: { model: "opus" },
        "code-review": { model: "sonnet" },
        "security-review": { model: "sonnet" },
        "spec-verify": { model: "sonnet" },
      },
    },
  });

  assert.throws(
    () => loadConfig({ ".factory.json": staleJson }),
    ConfigValidationError,
  );

  /** @type {import("./index.d.ts").VerifierPromotionRecord[]} */
  const promotions = [];
  const resolved = loadConfig(
    { ".factory.json": staleJson },
    {
      promoteStaleVerifiers: true,
      onVerifierPromotion: (p) => {
        promotions.push(p);
      },
    },
  );
  assert.equal(resolved.routing.stages["code-review"]?.model, "opus");
  assert.equal(resolved.routing.stages["security-review"]?.model, "opus");
  assert.equal(resolved.routing.stages["spec-verify"]?.model, "opus");
  assert.equal(promotions.length, 3);
  assert.deepEqual(
    promotions.map((p) => ({
      stage: p.stage,
      fromModel: p.fromModel,
      toModel: p.toModel,
    })),
    [
      { stage: "code-review", fromModel: "sonnet", toModel: "opus" },
      { stage: "security-review", fromModel: "sonnet", toModel: "opus" },
      { stage: "spec-verify", fromModel: "sonnet", toModel: "opus" },
    ],
  );
});

test("promoteStaleVerifiers enforces security-review strong floor, promotes enabled defaults, never downgrades, and keeps Haiku forbidden", () => {
  const secFloorPromoted = loadConfig(
    {
      ".factory.json": JSON.stringify({
        schemaVersion: 1,
        routing: {
          stages: {
            work: { model: "sonnet" },
            "security-review": { model: "sonnet" },
          },
        },
      }),
    },
    { promoteStaleVerifiers: true },
  );
  assert.equal(
    secFloorPromoted.routing.stages["security-review"]?.model,
    "opus",
  );

  const frontierWork = loadConfig(
    {
      ".factory.json": JSON.stringify({
        schemaVersion: 1,
        stages: {
          "code-review": { enabled: true },
          "spec-verify": { enabled: true },
        },
        routing: {
          stages: {
            work: { model: "best" },
          },
        },
      }),
    },
    { promoteStaleVerifiers: true },
  );
  assert.equal(frontierWork.routing.stages["code-review"]?.model, "best");
  assert.equal(frontierWork.routing.stages["spec-verify"]?.model, "best");

  const neverDowngrades = promoteStaleVerifiers("claude", {
    work: { model: "sonnet" },
    "code-review": { model: "opus" },
    "security-review": { model: "best" },
  });
  assert.equal(neverDowngrades.promotions.length, 0);
  assert.equal(neverDowngrades.stages["code-review"]?.model, "opus");
  assert.equal(neverDowngrades.stages["security-review"]?.model, "best");

  assert.throws(
    () =>
      loadConfig(
        {
          ".factory.json": JSON.stringify({
            schemaVersion: 1,
            routing: {
              stages: {
                work: { model: "opus" },
                "code-review": { model: "claude-haiku-4-5" },
              },
            },
          }),
        },
        { promoteStaleVerifiers: true },
      ),
    /haiku is disallowed/u,
  );
});
