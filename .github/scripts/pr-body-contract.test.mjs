import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { WORK_SIMPLIFY_COMMANDS } from "#actions/run-automation-core/commands/work-simplify.ts";
import {
  evaluateSimplifyResult,
  evaluateTidyResult,
  planSignedRevert,
  renderAdHocPrBody,
} from "#automation-core";
import { readTextRules } from "#automation-core/text-rules";
import { makeRenamedCheckout } from "#automation-core/text-rules/fixture";

import { renderUpstreamSyncPrBody } from "../../packages/automation-core/scripts/run-upstream-prompt-sync-step.mjs";
import { publishLanePullRequest } from "./automation-periodic-lane.mjs";
import * as simplifyLane from "./automation-simplify-run.mjs";
import * as tidyLane from "./automation-tidy-ops.mjs";
import "./use-text-rules-fixture.cjs";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const CHECK = ".github/actions/pr-require-checks/check-contract/body-findings.sh";
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "pr-body-contract-"));
after(() => fs.rmSync(temporary, { recursive: true, force: true }));

const readRules = () => readTextRules(process.env.STANDARDS_DIR);

function contractFindings(body) {
  const scratch = fs.mkdtempSync(path.join(temporary, "case-"));
  fs.writeFileSync(path.join(scratch, "title.txt"), "chore: fixture\n");
  fs.writeFileSync(path.join(scratch, "body.txt"), body);
  const script = `set -euo pipefail
    source "$1"
    resolved_standards_dir="\${REAL_STANDARDS_ROOT:-}"
    body_findings "$2"`;
  return execFileSync("bash", ["-c", script, "bash", path.join(ROOT, CHECK), scratch], {
    encoding: "utf8",
    env: {
      ...process.env,
      STANDARDS_DIR: path.join(temporary, "standards"),
      RUNNER_TEMP: process.env.RUNNER_TEMP || path.join(temporary, "runner"),
      GITHUB_PATH: process.env.GITHUB_PATH || path.join(temporary, "github-path"),
      RUNNER_OS: process.env.RUNNER_OS || "Linux",
      RUNNER_ARCH: process.env.RUNNER_ARCH || (process.arch === "arm64" ? "ARM64" : "X64"),
    },
  }).trim();
}

const agentOutput = (extra) => ({
  status: "changes-proposed",
  commits_reviewed: 1,
  targets_reviewed: 1,
  files_simplified: ["src/a.ts"],
  files_tidied: ["src/a.ts"],
  verification_command: "npm test",
  verification_passed: true,
  summary: "Removes a duplicate helper.",
  risk: null,
  ...extra,
});
const nothing = {
  files_simplified: [],
  files_tidied: [],
  verification_command: "",
  verification_passed: false,
};

async function laneFallback(lane) {
  let body;
  const pulls = {
    list: async () => ({ data: [] }),
    create: async (request) => {
      body = request.body;
      return { data: { number: 1 } };
    },
  };
  await publishLanePullRequest({
    github: { rest: { pulls } },
    repo: { owner: "o", repo: "r" },
    env: { STANDARDS_DIR: process.env.STANDARDS_DIR, PUSHED: "true", TARGET_BRANCH: "topic" },
    lane,
  });
  return body;
}

function normalized(payload) {
  const handler = new Map(WORK_SIMPLIFY_COMMANDS).get("normalize-pr-body");
  return handler({ payload, workspaceDir: temporary }).outputs["pr-body"];
}

const culprit = { sha: "a".repeat(40), message: "feat: break main", mergedAt: "2026-01-01" };
const revert = (extra, failingChecks) =>
  planSignedRevert({
    culprit: { ...culprit, ...extra },
    failingRunUrl: "https://github.com/o/r/actions/runs/1",
    failingChecks,
    textRules: readRules(),
  }).prBody;

const adHoc = (extra) =>
  renderAdHocPrBody({
    textRules: readRules(),
    capability: "custom",
    mode: "draft-pr",
    output: null,
    gaps: { unfinished: [], failed: [], unverified: [] },
    ...extra,
  });
const adHocOutput = {
  status: "changes-proposed",
  summary: "Removes a duplicate helper.",
  changes: ["Removes the helper."],
  checks: [{ command: "npm test", result: "passed", detail: "" }],
  remaining_work: [],
  risk: null,
  findings: [],
  files_changed: ["src/a.ts"],
};
const adHocGaps = {
  unfinished: ["The agent stopped at its time limit."],
  failed: [],
  unverified: ["Checks not run: the agent reported none."],
};

function syncBody({ refs = "", mappings = "- `a` -> `b`" }) {
  const directory = fs.mkdtempSync(path.join(temporary, "sync-"));
  const distribution = path.join(directory, ".standards-src", "distribution");
  fs.mkdirSync(distribution, { recursive: true });
  fs.writeFileSync(
    path.join(distribution, "sync-manifest.sh"),
    `printf '%s' '${mappings.replaceAll("'", "'\\''")}'\n`,
  );
  const file = path.join(directory, "body.md");
  execFileSync("bash", [path.join(ROOT, ".github/actions/build-sync-pr-body/build-body.sh")], {
    cwd: directory,
    env: {
      ...process.env,
      MANIFEST: "manifest.yml",
      PR_BODY: file,
      REFS: refs,
      STANDARDS_REF: "main",
      STANDARDS_SHA: "a".repeat(40),
      TARGET: "o/r",
      TARGET_COUNT: "1",
      LOCK_ADVANCES: "",
    },
  });
  return fs.readFileSync(file, "utf8");
}

function bumpBody(rows) {
  const script = `import json, os, sys, github_pr
rows = json.loads(sys.argv[1])
github_pr.policy_mod.standards_checkout = lambda: os.environ["STANDARDS_DIR"]
sys.stdout.write(github_pr.pr_body({"paths": [], "targets": "t"}, rows, "u", "p", []))`;
  return execFileSync("python3", ["-B", "-c", script, JSON.stringify(rows)], {
    cwd: path.join(ROOT, ".github/actions/bump-versions"),
    encoding: "utf8",
  });
}
const bumpRow = {
  tool: "t",
  current: "1",
  target: "2",
  releaseUrl: "https://example.com",
  class: "official",
  targetCooldown: 1,
  edits: [{ path: "f", old: "1", new: "2" }],
  verification: "checksum matched",
};

const writtenBody = "## Summary\n\nAdds it.\n\n## Verification\n\nTests.";
const WORK_PAYLOADS = [
  { body: writtenBody },
  { body: "Text" },
  { body: `Refs #12\n\n${writtenBody}` },
  { body: `Refs: #12 and some prose\n\n${writtenBody}` },
  { body: "## Summary\n\n## Verification\n\n## Risk\n" },
  { body: "```\nnever closed" },
  { body: "", summary: "Adds it." },
  { body: "" },
];

const GENERATORS = {
  "packages/automation-core/src/capabilities/code-simplification/simplify-result.ts": {
    bodies: () =>
      [{ prNumber: 3 }, {}, { rawOutput: agentOutput(nothing) }].map(
        (extra) =>
          evaluateSimplifyResult({
            textRules: readRules(),
            rawOutput: agentOutput(),
            hasPatchArtifact: true,
            ...extra,
          }).prBody,
      ),
  },
  "packages/automation-core/src/capabilities/code-tidying/tidy-planner.ts": {
    bodies: () =>
      [agentOutput(), agentOutput(nothing)].map(
        (rawOutput) =>
          evaluateTidyResult({ textRules: readRules(), rawOutput, hasPatchArtifact: true }).prBody,
      ),
  },
  ".github/scripts/automation-simplify-run.mjs": {
    bodies: async () => [await laneFallback(simplifyLane.SIMPLIFY_LANE ?? {})],
  },
  ".github/scripts/automation-tidy-ops.mjs": {
    bodies: async () => [await laneFallback(tidyLane.TIDY_LANE ?? {})],
  },
  "packages/automation-core/src/capabilities/red-main-recovery/recovery-decision.ts": {
    bodies: () => [revert({ prNumber: 4 }, ["test"]), revert({}, [])],
  },
  "packages/automation-core/src/capabilities/ad-hoc/ad-hoc-report.ts": {
    bodies: () => [
      adHoc({ output: adHocOutput, closesIssueNumber: 5 }),
      adHoc({ output: adHocOutput, relatedIssueRef: "#5" }),
      adHoc({ output: adHocOutput }),
      adHoc({ output: adHocOutput, gaps: adHocGaps }),
      adHoc({ gaps: adHocGaps }),
    ],
  },
  ".github/actions/run-automation-core/commands/work-simplify.ts": {
    bodies: () =>
      ["7", ""].flatMap((issueNumber) =>
        WORK_PAYLOADS.map((payload) => normalized({ ...payload, issueNumber })),
      ),
  },
  "packages/automation-core/scripts/run-upstream-prompt-sync-step.mjs": {
    bodies: () =>
      [["prompts/a.md"], []].map((changedPrompts) =>
        renderUpstreamSyncPrBody(
          { previousCommit: "a", sourceCommit: "b", changedPrompts },
          readRules(),
        ),
      ),
  },
  ".github/actions/build-sync-pr-body/build-body.sh": {
    bodies: () => [syncBody({ refs: "#5" }), syncBody({}), syncBody({ mappings: "" })],
  },
  ".github/actions/bump-versions/github_pr.py": {
    bodies: () => [
      bumpBody([bumpRow]),
      bumpBody([{ ...bumpRow, unverified: "no checksum is published." }]),
      bumpBody([{ ...bumpRow, verification: "" }]),
      bumpBody([]),
    ],
  },
};

const OLD_LINES =
  /^(?:#+ (?:Fix|Changes|Related|Follow-ups?|Not verified|Loosened checks)\b|[-*\s]*(?:No (?:related|linked) issue|Refs:? |Relates to:? ))/imu;

test("the check rejects a body without the sections", () => {
  assert.match(contractFindings("Adds it."), /Missing a "## Summary" section/u);
});

for (const [file, { bodies }] of Object.entries(GENERATORS)) {
  test(`the bodies of ${file} have the new form and pass the rest of the check`, async () => {
    for (const body of await bodies()) {
      assert.equal(contractFindings(body ?? ""), "", `body:\n${body}`);
      assert.deepEqual(
        body.match(/^## .+$/gmu),
        ["## Summary", "## Verification", "## Risk"],
        body,
      );
      assert.doesNotMatch(body, OLD_LINES);
      const [, afterRisk] = body.split("## Risk\n\nNone known");
      assert.match(afterRisk ?? "", /^(?:\n\nCloses #\d+)?(?:\n\n<!-- .+ -->)?\n?$/u, body);
    }
  });
}

test("a text closes each issue that it completes, and no other", () => {
  const closingLines = (body) => body.match(/^Closes .+$/gmu) ?? [];
  for (const payload of WORK_PAYLOADS) {
    const body = JSON.stringify(payload);
    assert.deepEqual(
      closingLines(normalized({ ...payload, issueNumber: "7" })),
      ["Closes #7"],
      body,
    );
    assert.deepEqual(closingLines(normalized({ ...payload, issueNumber: "" })), [], body);
  }
  const closing = adHoc({ output: adHocOutput, closesIssueNumber: 5 });
  assert.deepEqual(closingLines(closing), ["Closes #5"]);
  assert.deepEqual(closingLines(adHoc({ output: adHocOutput, relatedIssueRef: "#5" })), []);
});

const risky = {
  ...agentOutput(),
  risk: {
    door: "two-way",
    rollback: "Revert it.",
    blast_radius: "One script.",
    loosened_checks: ["A check."],
  },
};
const RENAMED = [
  ["## Risk", "## Hazards"],
  ["**Blast radius:**", "**Reach:**"],
  ["None known", "No hazard known"],
];

async function withRenamedRules(run) {
  const { STANDARDS_DIR } = process.env;
  const { standardsDir, remove } = makeRenamedCheckout();
  process.env.STANDARDS_DIR = standardsDir;
  try {
    return await run();
  } finally {
    process.env.STANDARDS_DIR = STANDARDS_DIR;
    remove();
  }
}

for (const [file, { bodies }] of Object.entries({
  ...GENERATORS,
  "the lanes with a known risk": {
    bodies: () => [
      evaluateSimplifyResult({ textRules: readRules(), rawOutput: risky, hasPatchArtifact: true })
        .prBody,
    ],
  },
})) {
  test(`the bodies of ${file} follow a heading, a label and a state that standards renames`, async () => {
    const before = await bodies();
    const after = await withRenamedRules(bodies);
    const follow = (body) =>
      RENAMED.reduce((text, [name, renamed]) => text.replaceAll(name, renamed), body);
    assert.deepEqual(after, before.map(follow));
    assert.notDeepEqual(after, before);
  });
}

test("a bump says what nobody checked and what was checked", () => {
  const body = bumpBody([{ ...bumpRow, unverified: "no checksum is published." }]);
  assert.ok(body.includes("- t: checksum matched\n\n**Unverified:** t: no checksum is published."));
  assert.ok(
    bumpBody([{ ...bumpRow, verification: "" }]).includes("**Unverified:** t: nothing was"),
  );
});

const WRITES_A_BODY = new RegExp(
  [
    String.raw`renderPrBriefing\(`,
    String.raw`renderPrText\(`,
    String.raw`completePrText\(`,
    String.raw`render-pr-text\.mjs`,
    String.raw`ensureOpenPullRequest\(`,
    String.raw`publishLanePullRequest\(`,
    String.raw`renderAdHocPrBody\(`,
    String.raw`planSignedRevert\(`,
    String.raw`pulls\??\.(create|update)\(`,
    String.raw`/pulls[\x60"']`,
    String.raw`createPullRequest\(|create-pull-request@`,
    String.raw`\bpr["', ]+(create|edit)\b`,
    String.raw`publish-sync-pr\s*$`,
    String.raw`["'\x60](?:\\n)*## (Summary|Verification)\b`,
    String.raw`^## (Summary|Verification)\b`,
  ].join("|"),
  "gm",
);

const RUN_ABOVE = "a generator in GENERATORS";
const CARRIES = "sends or passes on a body that a generator above wrote";

const KNOWN_SITES = {
  ".github/actions/build-sync-pr-body/build-body.sh": [1, RUN_ABOVE],
  ".github/actions/bump-versions/github_pr.py": [1, RUN_ABOVE],
  ".github/actions/bump-versions/publish.py": [2, CARRIES],
  ".github/actions/publish-sync-pr/publish-pr.cjs": [3, CARRIES],
  ".github/actions/publish-work-result/ready-work.mjs": [1, CARRIES],
  ".github/actions/run-ad-hoc-agent-ops/prepare.mjs": [1, "only reads pull requests"],
  ".github/actions/run-ad-hoc-agent-ops/publish.mjs": [2, CARRIES],
  ".github/actions/run-automation-core/commands/policy-classifier.ts": [1, CARRIES],
  ".github/actions/run-automation-core/commands/work-simplify.ts": [1, RUN_ABOVE],
  ".github/actions/setup-api-budget/api-budget.bash": [2, "only names gh commands"],
  ".github/scripts/automation-periodic-lane.mjs": [3, CARRIES],
  ".github/scripts/automation-red-main-ops.mjs": [2, CARRIES],
  ".github/scripts/automation-simplify-run.mjs": [1, RUN_ABOVE],
  ".github/scripts/automation-tidy-ops.mjs": [1, RUN_ABOVE],
  ".github/scripts/render-pr-text.mjs": [1, CARRIES],
  ".github/workflows/maintenance-sync-upstream-prompts.yml": [1, CARRIES],
  ".github/workflows/sync-standards.yml": [1, CARRIES],
  "packages/automation-core/scripts/run-upstream-prompt-sync-step.mjs": [1, RUN_ABOVE],
  "packages/automation-core/src/capabilities/ad-hoc/ad-hoc-report.ts": [2, RUN_ABOVE],
  "packages/automation-core/src/capabilities/code-simplification/simplify-result.ts": [
    1,
    RUN_ABOVE,
  ],
  "packages/automation-core/src/capabilities/code-tidying/tidy-planner.ts": [1, RUN_ABOVE],
  "packages/automation-core/src/capabilities/red-main-recovery/recovery-decision.ts": [
    2,
    RUN_ABOVE,
  ],
  "packages/automation-core/src/shared/code-hosting/github-comments.ts": [2, CARRIES],
  "packages/automation-core/src/shared/presentation/pr-briefing.ts": [
    3,
    "the renderer that the generators share",
  ],
  "packages/automation-core/src/shared/presentation/pr-template.ts": [
    1,
    "completes a written body for the generators",
  ],
};

function sourceFiles() {
  const listed = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ".github", "packages"],
    { cwd: ROOT, encoding: "utf8" },
  );
  return listed
    .split("\0")
    .filter((file) => /\.(?:[cm]?[jt]s|py|sh|bash|ps1|ya?ml)$/u.test(file))
    .filter((file) => !/(?:\.test\.|(?:^|\/)test_|fixtures|test-helpers|\/dist\/)/u.test(file))
    .filter((file) => fs.existsSync(path.join(ROOT, file)))
    .map((file) => [file, fs.readFileSync(path.join(ROOT, file), "utf8")]);
}

function sites() {
  return Object.fromEntries(
    sourceFiles()
      .map(([file, text]) => [file, text.match(WRITES_A_BODY)?.length ?? 0])
      .filter(([, count]) => count > 0),
  );
}

test("every generator is a known site", () => {
  for (const file of Object.keys(GENERATORS)) {
    assert.equal(KNOWN_SITES[file]?.[1], RUN_ABOVE, file);
  }
});

test("every place that writes a pull request body is known", () => {
  assert.deepEqual(
    sites(),
    Object.fromEntries(Object.entries(KNOWN_SITES).map(([file, [count]]) => [file, count])),
    "A file writes or sends a pull request body in a way this test does not know. Run the new body in GENERATORS, then record the count in KNOWN_SITES.",
  );
});
