import assert from "node:assert/strict";
import { test } from "node:test";

import { renderPrVerdictComment } from "./index.mjs";

const SHA = "c".repeat(40);

test("renderPrVerdictComment escapes emphasis and shows at most 20 reasons per list", () => {
  const body = renderPrVerdictComment({
    outcome: "fail",
    headSha: SHA,
    codeVerdict: "changes-requested",
    codeFindingsCount: 1,
    securityVerdict: "pass",
    securityFindingsCount: 0,
    failureReasons: Array.from({ length: 25 }, (_, i) => `**r${i}** _x_`),
    findings: [{ message: String.raw`**bold** _it_ \*`, action: "__a__" }],
  });
  assert.match(body, /<summary>❌ Failure reasons \(25\)<\/summary>/u);
  assert.match(body, /^- \\\*\\\*r19\\\*\\\* \\_x\\_$/mu);
  assert.ok(!body.includes("r20"));
  assert.match(body, /^- \(cut\) 5 more not shown\.$/mu);
  assert.ok(
    body.includes(String.raw`\*\*bold\*\* \_it\_ \\\*; *Fix:* \_\_a\_\_`),
  );
});
