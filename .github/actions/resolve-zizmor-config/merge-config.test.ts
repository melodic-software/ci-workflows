import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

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
  const { config: merged } = mergeZizmorConfigs(BASE_CONFIG, overlay);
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
  const { config: merged } = mergeZizmorConfigs(BASE_CONFIG, fullConfig, {
    strictRules: false,
  });
  assert.match(merged, /"melodic-software\/\*": ref-pin/u);
  assert.match(
    merged,
    /^ {2}github-app:\n {4}ignore:\n {6}- sync-standards\.yml:185$/mu,
  );
});

test("allows strictly-tighter head overlay to self-heal a disallowed rule in base overlay", () => {
  const brokenBase = `rules:
  artipacked:
    ignore:
      - work-respond-mention.yml:30
  dangerous-triggers:
    ignore:
      - work-respond-mention.yml:4
`;
  const cleanHead = `rules:
  dangerous-triggers:
    ignore:
      - work-respond-mention.yml:4
`;
  const { config: merged } = mergeZizmorConfigs(BASE_CONFIG, brokenBase, {
    headOverlayText: cleanHead,
  });
  assert.doesNotMatch(merged, /artipacked/u);
  assert.match(
    merged,
    /^ {2}dangerous-triggers:\n {4}ignore:\n {6}- work-respond-mention\.yml:4$/mu,
  );
});

test("rejects head overlay recovery when head tries to add a new ignore not in base", () => {
  const brokenBase = `rules:
  artipacked:
    ignore:
      - work-respond-mention.yml:30
  dangerous-triggers:
    ignore:
      - work-respond-mention.yml:4
`;
  const sneakingHead = `rules:
  dangerous-triggers:
    ignore:
      - work-respond-mention.yml:4
      - another-workflow.yml:1
`;
  assert.throws(
    () =>
      mergeZizmorConfigs(BASE_CONFIG, brokenBase, {
        headOverlayText: sneakingHead,
      }),
    /disallowed rule "artipacked"/u,
  );
});

test("rejects a PR head overlay introducing a disallowed rule even when base has no overlay", () => {
  const badHead = `rules:
  artipacked:
    ignore:
      - work-respond-mention.yml:30
`;
  assert.throws(
    () => mergeZizmorConfigs(BASE_CONFIG, null, { headOverlayText: badHead }),
    /disallowed rule "artipacked"/u,
  );
});

const SHARED_IGNORES_BASE = `rules:
  dangerous-triggers:
    ignore:
      - on-red-main-recovery.yml # synced
      - "on-pull-request-unblock.yml"
  unpinned-uses:
    config:
      policies:
        "*": hash-pin
`;

test("joins overlay ignores to a rule the base already defines, without duplicates", () => {
  const overlay = `rules:
  dangerous-triggers:
    ignore:
      - on-pull-request-unblock.yml
      - on-work-implement.yml
      - on-work-implement.yml
  github-app:
    ignore:
      - release.yml:42
`;
  const { config, overlayIgnores } = mergeZizmorConfigs(
    SHARED_IGNORES_BASE,
    overlay,
  );
  assert.equal(
    config,
    `rules:
  dangerous-triggers:
    ignore:
      - on-red-main-recovery.yml # synced
      - "on-pull-request-unblock.yml"
      - on-work-implement.yml
  unpinned-uses:
    config:
      policies:
        "*": hash-pin
  github-app:
    ignore:
      - release.yml:42
`,
  );
  assert.deepEqual(overlayIgnores, [
    {
      rule: "dangerous-triggers",
      entry: "on-pull-request-unblock.yml",
      inBase: true,
    },
    {
      rule: "dangerous-triggers",
      entry: "on-work-implement.yml",
      inBase: false,
    },
    { rule: "github-app", entry: "release.yml:42", inBase: false },
  ]);
});

test("leaves the base unchanged when it already holds every overlay ignore", () => {
  const { config } = mergeZizmorConfigs(
    SHARED_IGNORES_BASE,
    "rules:\n  dangerous-triggers:\n    ignore:\n      - on-red-main-recovery.yml\n",
  );
  assert.equal(config, SHARED_IGNORES_BASE);
});

test("follows the base list's own indentation and quoted rule name", () => {
  const { config } = mergeZizmorConfigs(
    'rules:\n  "github-app":\n    ignore:\n    - release.yml:1\n',
    "rules:\n  github-app:\n    ignore:\n      - release.yml:2\n",
  );
  assert.equal(
    config,
    'rules:\n  "github-app":\n    ignore:\n    - release.yml:1\n    - release.yml:2\n',
  );
});

test("keeps the base rule's own settings and rejects an overlay that sets them", () => {
  const base =
    "rules:\n  github-app:\n    disable: false\n    config:\n      strict: true\n";
  const { config } = mergeZizmorConfigs(
    base,
    "rules:\n  github-app:\n    ignore:\n      - release.yml:2\n",
  );
  assert.equal(
    config,
    "rules:\n  github-app:\n    ignore:\n      - release.yml:2\n    disable: false\n    config:\n      strict: true\n",
  );
  for (const setting of ["disable: true", "config:\n      strict: false"]) {
    assert.throws(
      () =>
        mergeZizmorConfigs(
          base,
          `rules:\n  github-app:\n    ignore:\n      - release.yml:2\n    ${setting}\n`,
        ),
      /may only set "ignore"/u,
    );
  }
});

test("names the base line to rewrite when its ignores are inline, and the rewrite clears it", () => {
  const overlay = "rules:\n  github-app:\n    ignore:\n      - release.yml:2\n";
  const merge = (base: string) =>
    mergeZizmorConfigs(base, overlay, { baseName: "zizmor.yaml" });
  assert.throws(
    () => merge("rules:\n  github-app:\n    ignore: [release.yml:1]\n"),
    /^Error: zizmor\.yaml:3: base rule "github-app" must use block style.+Fix: .+is not a fix\.$/u,
  );
  assert.throws(
    () => merge("rules:\n  github-app: { ignore: [release.yml:1] }\n"),
    /^Error: zizmor\.yaml:2: base rule "github-app" must use block style/u,
  );
  assert.equal(
    merge("rules:\n  github-app:\n    ignore:\n      - release.yml:1\n").config,
    "rules:\n  github-app:\n    ignore:\n      - release.yml:1\n      - release.yml:2\n",
  );
});

test("rejects an entry that hides extra YAML behind another line break", () => {
  for (const lineBreak of ["\r", "\u0085", "\u2028", "\u2029"]) {
    const smuggled = `evil.yml${lineBreak}  template-injection:${lineBreak}    disable: true`;
    assert.throws(
      () =>
        mergeZizmorConfigs(
          SHARED_IGNORES_BASE,
          `rules:\n  dangerous-triggers:\n    ignore:\n      - ${smuggled}\n`,
        ),
      /is not a workflow file\. Fix: .+is not a fix\.$/u,
      JSON.stringify(lineBreak),
    );
  }
  for (const entry of [
    "'evil.yml",
    "evil.yml: x",
    "[evil.yml]",
    "&a evil.yml",
  ]) {
    assert.throws(
      () =>
        mergeZizmorConfigs(
          BASE_CONFIG,
          `rules:\n  dangerous-triggers:\n    ignore:\n      - ${entry}\n`,
        ),
      /is not a workflow file/u,
      entry,
    );
  }
});

const LATER_IGNORES = `  concurrency-limits:
    ignore:
      - on-pull-request-review.yml
`;
const TRIGGER_OVERLAY =
  "rules:\n  dangerous-triggers:\n    ignore:\n      - ok.yml\n";

test("adds an ignore only to its own rule when a later rule also has ignores", () => {
  for (const eol of ["\n", "\r\n"]) {
    const base = (rule: string) =>
      `rules:\n${rule}${LATER_IGNORES}`.replaceAll("\n", eol);
    const merged = (rule: string) =>
      mergeZizmorConfigs(base(rule), TRIGGER_OVERLAY).config.replaceAll(
        "\r\n",
        "\n",
      );
    assert.equal(
      merged("  dangerous-triggers:\n    ignore:\n      - shared.yml\n"),
      `rules:\n  dangerous-triggers:\n    ignore:\n      - shared.yml\n      - ok.yml\n${LATER_IGNORES}`,
    );
    assert.equal(
      merged("  dangerous-triggers:\n    disable: false\n"),
      `rules:\n  dangerous-triggers:\n    ignore:\n      - ok.yml\n    disable: false\n${LATER_IGNORES}`,
    );
  }
});

test("keeps a last rule's ignores together when another rule is new, in either overlay order", () => {
  const triggers = "  dangerous-triggers:\n    ignore:\n      - ok.yml\n";
  const app = "  github-app:\n    ignore:\n      - r.yml:2\n";
  for (const overlay of [triggers + app, app + triggers]) {
    const { config } = mergeZizmorConfigs(
      "rules:\n  github-app:\n    ignore:\n      - r.yml:1\n",
      `rules:\n${overlay}`,
    );
    assert.equal(
      config,
      `rules:\n  github-app:\n    ignore:\n      - r.yml:1\n      - r.yml:2\n${triggers}`,
    );
  }
});

test("names the original base line when several rules are joined", () => {
  assert.throws(
    () =>
      mergeZizmorConfigs(
        "rules:\n  dangerous-triggers:\n    ignore:\n      - a.yml\n  github-app:\n    ignore: [r.yml:1]\n",
        "rules:\n  dangerous-triggers:\n    ignore:\n      - b.yml\n      - c.yml\n  github-app:\n    ignore:\n      - r.yml:2\n",
        { baseName: "zizmor.yaml" },
      ),
    /^Error: zizmor\.yaml:6: /u,
  );
});

test("stops when the base layout would lead to a second definition of the rule", () => {
  const rule = "dangerous-triggers:\n    ignore:\n      - shared.yml\n";
  for (const base of [
    `\uFEFFrules:\n  ${rule}`,
    `rules:\n    ${rule}`,
    "rules:\n  dangerous-triggers:\n      ignore:\n        - shared.yml\n",
    "rules: {}\n",
    "",
  ]) {
    assert.throws(
      () => mergeZizmorConfigs(base, TRIGGER_OVERLAY),
      /must use block style/u,
      JSON.stringify(base),
    );
  }
});

test("the command prints where each overlay ignore came from", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "zizmor-merge-"));
  try {
    const base = path.join(directory, "base.yaml");
    const overlay = path.join(directory, "overlay.yaml");
    const output = path.join(directory, "merged.yaml");
    writeFileSync(base, SHARED_IGNORES_BASE);
    writeFileSync(
      overlay,
      "rules:\n  dangerous-triggers:\n    ignore:\n      - on-pull-request-unblock.yml\n      - on-work-implement.yml\n",
    );
    const printed = execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("merge-config.mjs", import.meta.url)),
        ...["--base", base, "--overlay", overlay, "--output", output],
      ],
      { encoding: "utf8" },
    );
    assert.equal(
      printed,
      `zizmor ignore dangerous-triggers on-pull-request-unblock.yml: already in the base config, so the overlay line is redundant
zizmor ignore dangerous-triggers on-work-implement.yml: from the overlay
`,
    );
    assert.match(readFileSync(output, "utf8"), /- on-work-implement\.yml$/mu);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
