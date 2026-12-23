import assert from "node:assert/strict";
import test from "node:test";

import { checkSyncTargetAccess } from "./check.ts";

test("checkSyncTargetAccess allows reachable targets and blocks unreachable or invalid lists", () => {
  const out: string[] = [];
  assert.equal(
    checkSyncTargetAccess(
      {
        TARGET: "melodic-software/dotfiles",
        UNREACHABLE: '["melodic-software/medley"]',
      },
      (c) => out.push(c),
    ),
    0,
  );
  assert.equal(out.length, 0);

  assert.equal(
    checkSyncTargetAccess(
      {
        TARGET: "melodic-software/medley",
        UNREACHABLE: '["melodic-software/medley"]',
      },
      (c) => out.push(c),
    ),
    1,
  );
  assert.match(out.join(""), /cannot reach melodic-software\/medley/u);

  const badOut: string[] = [];
  assert.equal(
    checkSyncTargetAccess(
      { TARGET: "melodic-software/dotfiles", UNREACHABLE: "" },
      (c) => badOut.push(c),
    ),
    1,
  );
  assert.match(badOut.join(""), /no unreachable-repositories list/u);
});
