import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext, test } from "node:test";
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

test("accepts indentless YAML block sequences in repository overlays", () => {
  const overlay =
    "rules:\n  dangerous-triggers:\n    ignore:\n    - on-pull-request-review.yml\n    - file-demotion-issues.yml\n";
  const { config: merged } = mergeZizmorConfigs(BASE_CONFIG, overlay);
  assert.match(
    merged,
    /^ {2}dangerous-triggers:\n {4}ignore:\n {6}- on-pull-request-review\.yml\n {6}- file-demotion-issues\.yml$/mu,
  );
});

const appOverlay = (...entries: string[]) =>
  `rules:\n  github-app:\n    ignore:\n${entries.map((entry) => `      - ${entry}\n`).join("")}`;

const TOKEN_STEP = `      - name: Mint
        id: token # shared id
        uses: actions/create-github-app-token@v3
        with:
          owner: octo
`;

function releaseWorkflow(steps: string, laterJobs = "") {
  return `on: push\njobs:\n  publish:\n    runs-on: ubuntu-24.04\n    steps:\n${steps}${laterJobs}`;
}

function workflowsWith(context: TestContext, release: string) {
  const directory = mkdtempSync(path.join(tmpdir(), "zizmor-steps-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, "release.yml"), release);
  return directory;
}

function ignoredLines(config: string) {
  return [...config.matchAll(/^ {6}- (.+)$/gmu)].map(([, entry]) => entry);
}

test("a step entry follows its step when the step moves ten lines", (context) => {
  const overlay = appOverlay("release.yml#token");
  for (const [stepsBefore, line] of [
    ["", 8],
    ["      - run: |\n          id: token\n", 10],
    ["      - run: 'true'\n".repeat(10), 18],
  ] as const) {
    const { config, overlayIgnores } = mergeZizmorConfigs(
      BASE_CONFIG,
      overlay,
      {
        workflowsDirectory: workflowsWith(
          context,
          releaseWorkflow(stepsBefore + TOKEN_STEP),
        ),
      },
    );
    assert.deepEqual(ignoredLines(config), [`release.yml:${line}`]);
    assert.deepEqual(overlayIgnores, [
      {
        rule: "github-app",
        entry: `release.yml:${line}`,
        step: "release.yml#token",
        inBase: false,
      },
    ]);
  }
});

test("finds the step in every block layout that GitHub accepts", (context) => {
  for (const [layout, workflow, line] of [
    [
      "indentless steps with uses first",
      "jobs:\n  a:\n    steps:\n    - uses: x/y@v1\n      with:\n        id: other\n      id: token\n    timeout-minutes: 5\n",
      4,
    ],
    [
      "quoted keys and CRLF",
      'jobs:\r\n  a:\r\n    steps:\r\n      - "id": "token"\r\n        "uses": x/y@v1\r\n',
      5,
    ],
    [
      "an anchored step",
      "jobs:\n  a:\n    steps:\n      - &mint\n        id: token\n        uses: x/y@v1\n",
      6,
    ],
    [
      "a uses value on the next line",
      "jobs:\n  a:\n    steps:\n      - id: token\n        uses:\n          x/y@v1\n",
      6,
    ],
    [
      "a step in a parallel group",
      "jobs:\n  a:\n    steps:\n      - parallel:\n          - run: 'true'\n          - id: token\n            uses: x/y@v1\n",
      7,
    ],
    [
      "a step in an indentless parallel group",
      "jobs:\n  a:\n    steps:\n    - parallel:\n      - id: token\n        uses: x/y@v1\n    - id: later\n      uses: x/y@v1\n",
      6,
    ],
    [
      "a leading byte order mark",
      "\uFEFFjobs:\n  a:\n    steps:\n      - id: token\n        uses: x/y@v1\n",
      5,
    ],
  ] as const) {
    const { config } = mergeZizmorConfigs(
      BASE_CONFIG,
      appOverlay("release.yml#token"),
      { workflowsDirectory: workflowsWith(context, workflow) },
    );
    assert.deepEqual(ignoredLines(config), [`release.yml:${line}`], layout);
  }
});

test("a step entry that names nothing fails and says how to repair it", (context) => {
  const workflowsDirectory = workflowsWith(
    context,
    releaseWorkflow(`${TOKEN_STEP}      - id: shell\n        run: 'true'\n`),
  );
  for (const [entry, problem] of [
    ["release.yml#gone", /has no block-style step with id "gone"/u],
    [
      "release.yml#other.token",
      /job "other" of \S+ has no block-style step with id "token"/u,
    ],
    ["release.yml#shell", /step "shell" in \S+ has no "uses:"/u],
    ["missing.yml#token", /\.github\/workflows\/missing\.yml does not exist/u],
  ] as const) {
    assert.throws(
      () =>
        mergeZizmorConfigs(BASE_CONFIG, appOverlay(entry), {
          workflowsDirectory,
        }),
      (error: Error) => {
        assert.match(error.message, problem);
        assert.ok(error.message.includes(`ignore entry "${entry}": `));
        assert.match(error.message, /Fix: .+is not a fix\.$/u);
        return true;
      },
    );
  }
});

test("a step id used by two jobs fails, and either offered fix clears it", (context) => {
  const verifyJob = (id: string) =>
    `  verify:\n    steps:\n${TOKEN_STEP.replace("token #", `${id} #`)}`;
  const workflowsDirectory = workflowsWith(
    context,
    releaseWorkflow(TOKEN_STEP, verifyJob("token")),
  );
  const lines = (entry: string, directory: string) =>
    ignoredLines(
      mergeZizmorConfigs(BASE_CONFIG, appOverlay(entry), {
        workflowsDirectory: directory,
      }).config,
    );
  assert.throws(
    () => lines("release.yml#token", workflowsDirectory),
    /occurs 2 times in .+\(jobs: publish, verify\)\. Fix: give each step its own id, or, if this change adds the entry, write release\.yml#publish\.token or release\.yml#verify\.token\./u,
  );
  assert.deepEqual(lines("release.yml#verify.token", workflowsDirectory), [
    "release.yml:15",
  ]);
  assert.deepEqual(
    lines(
      "release.yml#token",
      workflowsWith(
        context,
        releaseWorkflow(TOKEN_STEP, verifyJob("verify-token")),
      ),
    ),
    ["release.yml:8"],
  );
  assert.throws(
    () =>
      lines(
        "release.yml#publish.token",
        workflowsWith(context, releaseWorkflow(TOKEN_STEP.repeat(2))),
      ),
    /occurs 2 times in .+Fix: give each step its own id\. /u,
  );
});

test("a step id used in a parallel group and in another job is ambiguous", (context) => {
  assert.throws(
    () =>
      mergeZizmorConfigs(BASE_CONFIG, appOverlay("release.yml#token"), {
        workflowsDirectory: workflowsWith(
          context,
          `jobs:\n  a:\n    steps:\n      - parallel:\n          - id: token\n            uses: x/y@v1\n  b:\n    steps:\n      - id: token\n        uses: x/y@v1\n`,
        ),
      }),
    /occurs 2 times in .+\(jobs: a, b\)/u,
  );
});

test("a line entry and step entries for the same step give one ignore", (context) => {
  const { config } = mergeZizmorConfigs(
    BASE_CONFIG,
    appOverlay(
      "release.yml:8",
      "release.yml#token",
      "release.yml#publish.token",
    ),
    { workflowsDirectory: workflowsWith(context, releaseWorkflow(TOKEN_STEP)) },
  );
  assert.deepEqual(ignoredLines(config), ["release.yml:8"]);
});

test("only github-app ignores can name a step", () => {
  assert.throws(
    () =>
      mergeZizmorConfigs(
        BASE_CONFIG,
        "rules:\n  dangerous-triggers:\n    ignore:\n      - release.yml#token\n",
      ),
    /is not a workflow file/u,
  );
});

test("a head overlay cannot add a step entry that the base lacks", (context) => {
  const workflowsDirectory = workflowsWith(
    context,
    releaseWorkflow(TOKEN_STEP + TOKEN_STEP.replace("token #", "second #")),
  );
  const head = appOverlay("release.yml#token", "release.yml#second");
  const merge = (base: string | null, headOverlayText: string) =>
    ignoredLines(
      mergeZizmorConfigs(BASE_CONFIG, base, {
        headOverlayText,
        workflowsDirectory,
      }).config,
    );
  assert.deepEqual(merge(null, head), []);
  assert.deepEqual(merge(appOverlay("release.yml#token"), head), [
    "release.yml:8",
  ]);
  assert.throws(
    () =>
      merge(
        appOverlay("release.yml#token"),
        appOverlay("release.yml#token", "release.yml#gone"),
      ),
    /ignore entry "release\.yml#gone": .+scoped token/u,
  );

  const brokenBase = `${appOverlay("release.yml#token")}  artipacked:\n    ignore:\n      - release.yml:1\n`;
  assert.throws(() => merge(brokenBase, head), /disallowed rule "artipacked"/u);
  assert.deepEqual(merge(brokenBase, appOverlay("release.yml#token")), [
    "release.yml:8",
  ]);
});

test("a change that removes the step passes only when it also removes the entry", (context) => {
  const workflowsDirectory = workflowsWith(
    context,
    releaseWorkflow("      - run: 'true'\n"),
  );
  const base = appOverlay("release.yml#token");
  const merge = (headOverlayText: string) =>
    mergeZizmorConfigs(BASE_CONFIG, base, {
      headOverlayText,
      workflowsDirectory,
    });
  assert.throws(() => merge(base), /delete the entry in the same change/u);
  for (const head of ["", appOverlay("release.yml:3"), BASE_CONFIG]) {
    const { config, droppedIgnores } = merge(head);
    assert.deepEqual(ignoredLines(config), []);
    assert.deepEqual(droppedIgnores, [
      { rule: "github-app", entry: "release.yml#token" },
    ]);
  }
});

test("the command reads workflows from the repository that holds the overlay", (context) => {
  const parent = mkdtempSync(path.join(tmpdir(), "zizmor-overlay-"));
  context.after(() => rmSync(parent, { recursive: true, force: true }));
  const repository = path.join(parent, ".github");
  const workflows = path.join(repository, ".github", "workflows");
  mkdirSync(workflows, { recursive: true });
  writeFileSync(
    path.join(workflows, "release.yml"),
    releaseWorkflow(TOKEN_STEP),
  );
  const base = path.join(parent, "base.yaml");
  writeFileSync(base, BASE_CONFIG);
  const output = path.join(parent, "merged.yaml");
  for (const location of ["zizmor.yaml", ".github/zizmor.yaml"]) {
    const overlay = path.join(repository, location);
    writeFileSync(overlay, appOverlay("release.yml#token"));
    const printed = execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("merge-config.mjs", import.meta.url)),
        ...["--base", base, "--overlay", overlay, "--output", output],
        "--allow-full-config",
      ],
      { cwd: parent, encoding: "utf8" },
    );
    assert.equal(
      printed,
      "zizmor ignore github-app release.yml#token (release.yml:8): from the overlay\n",
    );
    assert.deepEqual(ignoredLines(readFileSync(output, "utf8")), [
      "release.yml:8",
    ]);
  }
});

test("a second workflows folder cannot redirect a step entry", (context) => {
  const repository = mkdtempSync(path.join(tmpdir(), "zizmor-decoy-"));
  context.after(() => rmSync(repository, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    const target = path.join(repository, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
    return target;
  };
  const base = write("base.yaml", BASE_CONFIG);
  const overlay = write(".github/zizmor.yaml", appOverlay("release.yml#token"));
  write(".github/workflows/release.yml", releaseWorkflow(TOKEN_STEP));
  write(
    ".github/.github/workflows/release.yml",
    releaseWorkflow(`      - run: 'true'\n${TOKEN_STEP}`),
  );
  const output = path.join(repository, "merged.yaml");
  const merge = () =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("merge-config.mjs", import.meta.url)),
        ...["--base", base, "--head-overlay", overlay],
        ...["--overlay", overlay, "--output", output],
      ],
      { encoding: "utf8" },
    );
  const refused = merge();
  assert.equal(refused.status, 1);
  assert.match(
    refused.stderr,
    /both .+ and .+ exist.+Fix: .+is not a fix\.$/mu,
  );

  rmSync(path.join(repository, ".github", ".github"), { recursive: true });
  assert.equal(merge().status, 0);
  assert.deepEqual(ignoredLines(readFileSync(output, "utf8")), [
    "release.yml:8",
  ]);
});
