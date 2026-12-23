import assert from "node:assert/strict";
import test from "node:test";

import { loadConfigStrict, parseCodeqlChecksConfig, parsePrContractChecksConfig } from "./index.ts";
import type { Rejection } from "./types.ts";

test("parseCodeqlChecksConfig validates languages, thresholds, and rejects unknown or invalid values", () => {
  const rejections: Rejection[] = [];
  assert.equal(parseCodeqlChecksConfig(undefined, rejections), undefined);
  assert.equal(rejections.length, 0);

  const valid = parseCodeqlChecksConfig(
    {
      languages: ["actions", "csharp", "go", "javascript-typescript", "python"],
      minRateLimitRemaining: 0,
      maxAgeDays: 0.5,
    },
    rejections,
  );
  assert.equal(rejections.length, 0);
  assert.deepEqual(valid, {
    languages: ["actions", "csharp", "go", "javascript-typescript", "python"],
    minRateLimitRemaining: 0,
    maxAgeDays: 0.5,
  });

  for (const [bad, pattern] of [
    ["not-an-object", /checks\.codeql/u],
    [{ languages: [] }, /checks\.codeql\.languages/u],
    [{ languages: ["rust"] }, /checks\.codeql\.languages\[0\]/u],
    [{ languages: ["go", "go"] }, /checks\.codeql\.languages\[1\]/u],
    [{ minRateLimitRemaining: -1 }, /checks\.codeql\.minRateLimitRemaining/u],
    [{ minRateLimitRemaining: 1.5 }, /checks\.codeql\.minRateLimitRemaining/u],
    [{ maxAgeDays: 0 }, /checks\.codeql\.maxAgeDays/u],
    [{ maxAgeDays: -2 }, /checks\.codeql\.maxAgeDays/u],
    [{ maxAgeDays: "7" }, /checks\.codeql\.maxAgeDays/u],
    [{ extra: true }, /checks\.codeql\.extra/u],
  ] as const) {
    assert.throws(() => loadConfigStrict({ schemaVersion: 1, checks: { codeql: bad } }), pattern);
  }
});

test("parsePrContractChecksConfig validates every option and rejects invalid types or bounds", () => {
  const rejections: Rejection[] = [];
  assert.equal(parsePrContractChecksConfig(undefined, rejections), undefined);
  assert.equal(rejections.length, 0);

  const valid = parsePrContractChecksConfig(
    {
      draft: "allow",
      exemptAuthors: [],
      enforceHoldLabel: false,
      allowForks: true,
      holdLabel: "hold",
      titleMode: "off",
      types: ["feat", "fix"],
      requireScope: true,
      doNotMergeLabel: "dnm",
      linkageLabel: "needs-issue",
      linkageMode: "off",
      issueRefPattern: "#[0-9]+",
      prTemplatePath: ".github/PULL_REQUEST_TEMPLATE.md",
      rateLimitWaitSeconds: 0,
      ownerApprovalPaths: ["infra/rulesets/**"],
    },
    rejections,
  );
  assert.equal(rejections.length, 0);
  assert.equal(valid?.rateLimitWaitSeconds, 0);
  assert.equal(valid?.allowForks, true);
  assert.deepEqual(valid?.exemptAuthors, []);
  assert.deepEqual(valid?.ownerApprovalPaths, ["infra/rulesets/**"]);
  assert.equal(valid?.titleMode, "off");
  assert.equal(valid?.linkageMode, "off");

  for (const [bad, pattern] of [
    [123, /checks\.prContract/u],
    [{ draft: "invalid" }, /checks\.prContract\.draft/u],
    [{ exemptAuthors: "dependabot[bot]" }, /checks\.prContract\.exemptAuthors/u],
    [{ exemptAuthors: [""] }, /checks\.prContract\.exemptAuthors\[0\]/u],
    [{ enforceHoldLabel: "true" }, /checks\.prContract\.enforceHoldLabel/u],
    [{ allowForks: "true" }, /checks\.prContract\.allowForks/u],
    [{ holdLabel: "" }, /checks\.prContract\.holdLabel/u],
    [{ ownerApprovalPaths: "**" }, /checks\.prContract\.ownerApprovalPaths/u],
    [{ types: [""] }, /checks\.prContract\.types\[0\]/u],
    [{ requireScope: "false" }, /checks\.prContract\.requireScope/u],
    [{ doNotMergeLabel: "" }, /checks\.prContract\.doNotMergeLabel/u],
    [{ linkageLabel: "" }, /checks\.prContract\.linkageLabel/u],
    [{ constructor: "off" }, /checks\.prContract\.constructor/u],
    [{ titleMode: "advisory" }, /checks\.prContract\.titleMode/u],
    [{ linkageMode: "strict" }, /checks\.prContract\.linkageMode/u],
    [{ issueRefPattern: "" }, /checks\.prContract\.issueRefPattern/u],
    [{ prTemplatePath: "" }, /checks\.prContract\.prTemplatePath/u],
    [{ rateLimitWaitSeconds: -1 }, /checks\.prContract\.rateLimitWaitSeconds/u],
    [{ rateLimitWaitSeconds: 3601 }, /checks\.prContract\.rateLimitWaitSeconds/u],
    [{ rateLimitWaitSeconds: 12.5 }, /checks\.prContract\.rateLimitWaitSeconds/u],
    [{ bogus: true }, /checks\.prContract\.bogus/u],
  ] as const) {
    assert.throws(
      () => loadConfigStrict({ schemaVersion: 1, checks: { prContract: bad } }),
      pattern,
    );
  }
});
