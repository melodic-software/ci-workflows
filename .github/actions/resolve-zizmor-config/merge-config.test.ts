import assert from "node:assert/strict";
import { test } from "node:test";

import { isFullZizmorConfig, mergeZizmorConfigs } from "./merge-config.mjs";

const BASE_CONFIG = `rules:
  dependabot-cooldown:
    config:
      days: 3
  unpinned-uses:
    config:
      policies:
        "melodic-software/*": ref-pin
        "*": hash-pin
`;

test("isFullZizmorConfig detects base policy rules and ignores overlays", () => {
  assert.equal(isFullZizmorConfig(BASE_CONFIG), true);
  assert.equal(
    isFullZizmorConfig(
      "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml:185\n",
    ),
    false,
  );
});

test("merges line-pinned github-app ignores alongside dangerous-triggers", () => {
  const overlay = `rules:
  dangerous-triggers:
    ignore:
      - on-pull-request-review.yml:6
  github-app:
    ignore:
      - sync-standards.yml:185
      - release.yaml:42
`;
  const merged = mergeZizmorConfigs(BASE_CONFIG, overlay);
  assert.match(merged, /^ {2}unpinned-uses:/mu);
  assert.match(
    merged,
    /^ {2}dangerous-triggers:\n {4}ignore:\n {6}- on-pull-request-review\.yml:6$/mu,
  );
  assert.match(
    merged,
    /^ {2}github-app:\n {4}ignore:\n {6}- sync-standards\.yml:185\n {6}- release\.yaml:42$/mu,
  );
});

test("rejects unpinned github-app entries, wildcards, disable flags, and disallowed rules", () => {
  assert.throws(
    () =>
      mergeZizmorConfigs(
        BASE_CONFIG,
        "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml\n",
      ),
    /line-pinned/u,
  );
  assert.throws(
    () =>
      mergeZizmorConfigs(
        BASE_CONFIG,
        "rules:\n  github-app:\n    ignore:\n      - sync-standards.yml:abc\n",
      ),
    /line-pinned/u,
  );
  assert.throws(
    () =>
      mergeZizmorConfigs(
        BASE_CONFIG,
        "rules:\n  github-app:\n    ignore:\n      - '*.yml:10'\n",
      ),
    /without wildcards/u,
  );
  assert.throws(
    () =>
      mergeZizmorConfigs(
        BASE_CONFIG,
        "rules:\n  github-app:\n    disable: true\n",
      ),
    /may only set "ignore"/u,
  );
  assert.throws(
    () =>
      mergeZizmorConfigs(
        BASE_CONFIG,
        "rules:\n  unpinned-uses:\n    disable: true\n",
      ),
    /disallowed rule "unpinned-uses"/u,
  );
});

test("strictRules=false extracts allowed overlay rules from a full config without replacing base rules", () => {
  const fullConfig = `rules:
  unpinned-uses:
    config:
      policies:
        "*": hash-pin
  github-app:
    ignore:
      - sync-standards.yml:185
`;
  const merged = mergeZizmorConfigs(BASE_CONFIG, fullConfig, {
    strictRules: false,
  });
  assert.match(merged, /"melodic-software\/\*": ref-pin/u);
  assert.match(
    merged,
    /^ {2}github-app:\n {4}ignore:\n {6}- sync-standards\.yml:185$/mu,
  );
});
