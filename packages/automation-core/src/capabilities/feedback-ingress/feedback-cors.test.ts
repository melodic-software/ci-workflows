import assert from "node:assert/strict";
import { test } from "node:test";

import { compileOriginAllowlist, isOriginAllowed } from "./feedback-cors.ts";

test("an allowed origin may be configured with a trailing slash", () => {
  const allowlist = compileOriginAllowlist([
    "https://demo.example.com/",
    "https://*-previews.example.com/",
  ]);

  assert.deepEqual(allowlist.rejected, []);
  assert.equal(isOriginAllowed("https://demo.example.com", allowlist), true);
  assert.equal(isOriginAllowed("https://pr-1-previews.example.com", allowlist), true);
  assert.equal(isOriginAllowed("https://other.example.com", allowlist), false);
});
