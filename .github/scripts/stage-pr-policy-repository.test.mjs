import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildPolicyEvaluator,
  loadPolicyInputFromPayload,
} from "../actions/run-automation-core/commands/pr-verdict-policy.ts";
import {
  ACTIONS_LOCK,
  agentPrompts230,
  automationConsole262,
  claudeCodePlugins24292,
  claudeCodePlugins24294,
  dotfiles2769,
  dotGithub445,
  LOCK_PATH,
  lockEntry,
  provisioning1586,
  SETUP_NODE,
  standards1884,
} from "./merge-risk-hold-fixtures.mjs";
import { stagePolicyInputFile } from "./stage-policy-input.mjs";

const OWNER = { id: 101, login: "org-owner", type: "User" };
const OWNER_COMMIT = {
  authorId: OWNER.id,
  authorLogin: OWNER.login,
  authorType: OWNER.type,
  committerId: OWNER.id,
  committerLogin: OWNER.login,
  committerType: OWNER.type,
  verified: true,
};
const DIFF_OPTIONS = ["--no-color", "--no-ext-diff", "--no-renames", "--unified=3"];
const GATE = "workflow-permissions-or-gate-condition-removed";
const UNPINNED = "workflow-unpinned-action-added";
const SOFT_FAIL = "workflow-continue-on-error-added";
const SCHEDULE = "workflow-schedule-changed";
const TRIGGER = "workflow-privileged-trigger-added";
const WRITE = "workflow-write-permission-added";

function applyEdits(text, edits) {
  return edits.reduce((current, [from, to]) => {
    assert.ok(current.includes(from), `edit not found: ${from}`);
    return current.replace(from, () => to);
  }, text);
}

function createRepository(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "merge-risk-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: directory, encoding: "utf8" },
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  return {
    directory,
    git,
    commit(files) {
      for (const [name, text] of Object.entries(files)) {
        const file = path.join(directory, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      }
      git("add", "--all", "--force");
      git("commit", "--quiet", "--message=change");
      return git("rev-parse", "HEAD");
    },
  };
}

function judge(t, change, { edits = [], headFiles = {}, trusted = true } = {}) {
  const repository = createRepository(t);
  const { directory, git } = repository;
  const base = repository.commit({ [change.path]: change.base, [LOCK_PATH]: ACTIONS_LOCK });
  const headText = applyEdits(change.base, [...change.edits, ...edits]);
  const headSha = repository.commit({ [change.path]: headText, ...headFiles });
  const temp = fs.mkdtempSync(path.join(directory, "runner-"));
  const write = (name, text) => {
    fs.writeFileSync(path.join(temp, name), text);
    return path.join(temp, name);
  };
  write("partition-payload.json", JSON.stringify({ mergeBase: base }));
  const files = git("diff", "--name-status", "--no-renames", base, headSha)
    .split("\n")
    .map((line) => line.split("\t"))
    .map(([status, filename]) => ({ status, filename, additions: 1 }));
  stagePolicyInputFile(
    {
      CONTEXT_DIR: temp,
      RUNNER_TEMP: temp,
      META_FILE: write(
        "meta.json",
        JSON.stringify({
          authorLogin: OWNER.login,
          authorId: OWNER.id,
          isSameRepo: true,
          commits: [OWNER_COMMIT],
        }),
      ),
      RISK_FILE: write("risk.json", JSON.stringify({ files })),
      PATCH_FILE: write("pr.patch", `${git("diff", ...DIFF_OPTIONS, base, headSha)}\n`),
      HEAD_SHA: headSha,
      GITHUB_REPOSITORY: "melodic-software/example",
      GITHUB_WORKSPACE: directory,
    },
    trusted ? base : "",
  );
  const evaluate = buildPolicyEvaluator({
    payload: {},
    loaded: loadPolicyInputFromPayload({ policyInputFile: path.join(temp, "policy-input.json") }),
    headSha,
    trustedOwnerIds: [OWNER.id],
  });
  return evaluate({
    securityVerdict: "pass",
    securityFindingsCount: 0,
    codeVerdict: "pass",
    codeFindingsCount: 0,
  });
}

function assertAllowed(decision) {
  assert.equal(decision.tier, "allow-with-digest", decision.reasons.join("\n"));
}

function assertHeld(decision, ...ruleIds) {
  assert.equal(decision.tier, "hold-critical");
  const named = [...decision.reasons.join("\n").matchAll(/([a-z-]+) at \S+:\d+/gu)];
  assert.deepEqual(new Set(named.map((match) => match[1])), new Set(ruleIds));
}

test("false alarms of 2026-12-27 that the rule can disprove are allowed", async (t) => {
  for (const [name, change] of Object.entries({ agentPrompts230, dotfiles2769 })) {
    await t.test(name, (t) => {
      assertAllowed(judge(t, change));
      assert.equal(judge(t, change, { trusted: false }).tier, "hold-critical");
    });
  }
});

test("holds that remain name only the signals that the rule cannot disprove", (t) => {
  assertHeld(judge(t, claudeCodePlugins24292), GATE);
  assertHeld(judge(t, dotGithub445), SCHEDULE, GATE);
  assertHeld(judge(t, standards1884), SCHEDULE, GATE);
  assertHeld(judge(t, automationConsole262), SCHEDULE);
  assertHeld(judge(t, provisioning1586), GATE);
  assertHeld(judge(t, claudeCodePlugins24294), GATE);
});

test("a hold names every signal with its file and line", (t) => {
  const { reasons } = judge(t, dotGithub445, { trusted: false });
  assert.deepEqual(reasons, [
    `permission-widening change on reversible-ci path(s): ${UNPINNED} at ${dotGithub445.path}:18`,
    `control-weakening change on reversible-ci path(s): ${GATE} at ${dotGithub445.path}:14 (removed line)`,
    `schedule change or cost-increasing infrastructure: ${SCHEDULE} at ${dotGithub445.path}:9`,
  ]);
});

test("a protected-path hold names the path without its unsafe characters", (t) => {
  const change = { path: "infra/<!-- x -->.tf", base: "a", edits: [["a", "b"]] };
  assert.deepEqual(judge(t, change).reasons, [
    "touches irreversible live-prod/IaC path(s): infra/??-- x --?.tf",
  ]);
});

test("only first-party actions that the base lock pins count as pinned", (t) => {
  const held = (action, headFiles) =>
    assertHeld(judge(t, agentPrompts230, { edits: [[SETUP_NODE, action]], headFiles }), UNPINNED);
  const withLock = (from, to) => ({ [LOCK_PATH]: applyEdits(ACTIONS_LOCK, [[from, to]]) });
  held("evil/setup-node@v7");
  held("astral-sh/setup-uv@v9");
  held("actions/setup-node@main");
  held("actions/cache@v6", withLock(SETUP_NODE, "actions/cache@v6"));
  held(SETUP_NODE, withLock(SETUP_NODE, "actions/setup-node@v8"));
  held(SETUP_NODE, withLock(lockEntry(SETUP_NODE, "b"), lockEntry(SETUP_NODE, "e")));
  held("actions/setup-node/../../evil/x@v7");
  held("actions/setup-node/./sub@v7");
  held("melodic-software/ci-workflows/.github/workflows/pr-review.yml@main");
});

test("gates that a change removes, widens, or disables stay held", async (t) => {
  const schemas = "!github.event.pull_request.draft && needs.detect-changes.outputs.run-url == ''";
  const { path: file, base } = claudeCodePlugins24292;
  const gate = `    if: \${{ github.event.pull_request.draft != true }}\n`;
  const cases = {
    "an || that widens the gate": [
      dotGithub445,
      [[schemas, `(${schemas} || github.actor == 'x')`]],
      [SCHEDULE, GATE],
    ],
    "a gate switched off": [dotGithub445, [[schemas, `${schemas} && false`]], [SCHEDULE, GATE]],
    "a clause dropped while another is added": [
      dotGithub445,
      [[schemas, "!github.event.pull_request.draft"]],
      [SCHEDULE, GATE],
    ],
    "!cancelled() without the result of the needed job": [
      claudeCodePlugins24292,
      [["needs.select-tests-windows.result == 'success' && ", ""]],
      [GATE],
    ],
    "a clause dropped from an output that other jobs read": [
      {
        path: file,
        base: base.replace(
          "    steps:\n",
          `    outputs:\n      ok: >-\n        \${{ steps.a.outputs.x == 'y'\n        && steps.b.outcome == 'success' }}\n    steps:\n`,
        ),
        edits: [["\n        && steps.b.outcome == 'success' }}", " }}"]],
      },
      [],
      [GATE],
    ],
    "a gate that a trailing newline makes always true": [
      { path: file, base, edits: [[gate, gate.replace("if: ", "if: |\n      ")]] },
      [],
      [GATE],
    ],
  };
  for (const [name, [change, edits, ruleIds]] of Object.entries(cases)) {
    await t.test(name, (t) => assertHeld(judge(t, change, { edits }), ...ruleIds));
  }
});

test("a line that moves to another step or job is not merely re-indented", (t) => {
  const softFail = "        continue-on-error: true\n";
  const lint = "      - name: Lint\n";
  const scan = "      - name: Scan\n";
  const steps = {
    path: dotfiles2769.path,
    base: `on: push\njobs:\n  a:\n    steps:\n${lint}${softFail}        run: ./lint.sh\n${scan}        run: ./scan.sh\n`,
    edits: [
      [softFail, ""],
      [scan, `${scan}${softFail}`],
    ],
  };
  assertHeld(judge(t, steps), SOFT_FAIL);
  const group = "      - parallel:\n";
  const wholeGroup = `      - continue-on-error: true\n        parallel:\n`;
  assertHeld(judge(t, dotfiles2769, { edits: [[group, wholeGroup]] }), SOFT_FAIL);
  const jobs = {
    path: dotfiles2769.path,
    base: "on: push\njobs:\n  a:\n    permissions:\n      contents: write\n  b:\n    permissions:\n      contents: read\n",
    edits: [
      ["contents: write", "contents: none"],
      ["contents: read", "contents: write"],
    ],
  };
  assertHeld(judge(t, jobs), WRITE);
});

test("a line that moves to a similar group, copy, or matrix entry stays held", async (t) => {
  const soft = "continue-on-error: true";
  const group = (command, ...lines) =>
    `      - parallel:\n          - run: ${command}\n${lines.map((line) => `        ${line}\n`).join("")}`;
  const testCommand = "./test.sh";
  const suite = (name) => `${testCommand}\n            env: { SUITE: ${name} }`;
  const unit = suite("unit");
  const integration = suite("integration");
  const plain = `      - run: ${testCommand}\n`;
  const plainSoft = `${plain}        ${soft}\n`;
  const entry = (name, value) => `          - name: ${name}\n            ${value}\n`;
  const steps = (body) => `on: push\njobs:\n  a:\n    steps:\n${body}`;
  const groupName = "name: Tests";
  const softGroup = steps(
    `      - ${soft}\n        ${groupName}\n        parallel:\n          - run: ${testCommand}\n`,
  );
  const memberSoft = `\n            ${soft}`;
  const conditionalGroup = (member) =>
    group(`${testCommand}${member}`, "if: github.event_name == 'push'");
  const matrix = (body) =>
    `on: push\njobs:\n  a:\n    strategy:\n      matrix:\n        include:\n${body}`;
  const cases = {
    "an unnamed parallel group": [
      steps(`${group("./lint.sh", soft)}${group("./scan.sh")}`),
      steps(`${group("./lint.sh")}${group("./scan.sh", soft)}`),
      SOFT_FAIL,
    ],
    "parallel groups with the same command but different environments": [
      steps(`${group(unit, soft)}${group(integration)}`),
      steps(`${group(unit)}${group(integration, soft)}`),
      SOFT_FAIL,
    ],
    "a parallel group with a new condition": [
      softGroup,
      steps(group(testCommand, groupName, "if: github.event_name == 'push'", soft)),
      SOFT_FAIL,
    ],
    "the same step in a parallel group with another condition": [
      steps(`${conditionalGroup(memberSoft)}${group(testCommand)}`),
      steps(`${conditionalGroup("")}${group(`${testCommand}${memberSoft}`)}`),
      SOFT_FAIL,
    ],
    "a second copy of the same step": [
      steps(`${plain}${plainSoft}`),
      steps(`${plainSoft}${plainSoft}`),
      SOFT_FAIL,
    ],
    "a matrix entry": [
      matrix(`${entry("lint", soft)}${entry("scan", "continue-on-error: false")}`),
      matrix(`${entry("lint", "continue-on-error: false")}${entry("scan", soft)}`),
      SOFT_FAIL,
    ],
    "a permission level in a matrix entry": [
      matrix(`${entry("lint", "contents: write")}${entry("scan", "contents: read")}`),
      matrix(`${entry("lint", "contents: read")}${entry("scan", "contents: write")}`),
      WRITE,
    ],
  };
  for (const [name, [base, head, rule]] of Object.entries(cases)) {
    await t.test(name, (t) => {
      assertHeld(judge(t, { path: dotfiles2769.path, base, edits: [[base, head]] }), rule);
    });
  }
  await t.test("moving the line within the same parallel group is allowed", (t) => {
    const edits = [[softGroup, steps(group(testCommand, groupName, soft))]];
    assertAllowed(judge(t, { path: dotfiles2769.path, base: softGroup, edits }));
  });
});

test("a document start marker does not hide the parsed workflow", (t) => {
  const { path: file, base, edits } = dotfiles2769;
  assertAllowed(judge(t, { path: file, base: `---\n${base}`, edits }));
});

test("a privileged trigger that widens on a re-indented line stays held", async (t) => {
  const widened = {
    pull_request_target: ["types: [labeled]", "types: [labeled, opened]"],
    workflow_run: ["workflows: [Build]", "workflows: [Build, Lint]"],
  };
  for (const [trigger, [before, after]] of Object.entries(widened)) {
    await t.test(trigger, (t) => {
      const change = {
        path: dotfiles2769.path,
        base: `on:\n  ${trigger}:\n    ${before}\njobs: {}\n`,
        edits: [[`  ${trigger}:\n    ${before}`, `    ${trigger}:\n      ${after}`]],
      };
      assertHeld(judge(t, change), TRIGGER);
    });
  }
});

const DAILY = "0 3 * * *";
const LATER = "0 9 * * *";
const ON_SCHEDULE = "on:\n  schedule:\n";
const cronLine = (cron) => `    - cron: '${cron}'\n`;
const scheduleFrom = (condition, ...edits) => ({
  path: dotfiles2769.path,
  base: `${ON_SCHEDULE}${cronLine(DAILY)}jobs:\n  nightly:\n    if: ${condition}\n    steps:\n      - run: ./nightly.sh\n`,
  edits,
});
const ANY_SCHEDULE = "github.event_name == 'schedule'";
const toCron = (cron) => [DAILY, cron];

test("a schedule that runs more often stays held", (t) => {
  const daily = '"37 14 * * *"';
  const flowEntries = `    - { cron: '${DAILY}' }\n    - { cron: '0 15 * * *' }\n`;
  assertHeld(judge(t, standards1884, { edits: [[daily, '"37 14,15 * * *"']] }), SCHEDULE, GATE);
  assertHeld(judge(t, standards1884, { edits: [[daily, '"@daily"']] }), SCHEDULE, GATE);
  assertHeld(judge(t, scheduleFrom(ANY_SCHEDULE, [cronLine(DAILY), flowEntries])), SCHEDULE);
});

test("a schedule change that can stop a job stays held", async (t) => {
  const conditions = {
    "a property": `github.event.schedule == '${DAILY}'`,
    "an index": `github['event']['schedule'] == '${DAILY}'`,
    "an expression on two lines": `|\n      github.event\n      .schedule == '${DAILY}'`,
    "an expression with spaces": `github['event'] . schedule == '${DAILY}'`,
  };
  for (const [name, condition] of Object.entries(conditions)) {
    await t.test(`the old schedule is named by ${name}`, (t) => {
      const change = scheduleFrom(condition, toCron(LATER));
      assertHeld(judge(t, change), SCHEDULE);
    });
  }
  await t.test("the new schedule never runs", (t) => {
    assertHeld(judge(t, scheduleFrom(ANY_SCHEDULE, toCron("0 5 30 2 *"))), SCHEDULE);
  });
  await t.test("a matrix axis named steps reads the schedule", (t) => {
    const change = scheduleFrom(ANY_SCHEDULE, toCron(LATER));
    const matrix = `    strategy:\n      matrix:\n        steps: ['\${{ github.event.schedule }}']\n`;
    const base = change.base.replace("    steps:", `${matrix}$&`);
    assertHeld(judge(t, { ...change, base }), SCHEDULE);
  });
  await t.test("the workflow could not be read", (t) => {
    const change = scheduleFrom(ANY_SCHEDULE, toCron(LATER));
    assertHeld(judge(t, change, { trusted: false }), SCHEDULE);
  });
});

test("a removed schedule is named by the removed line", (t) => {
  const change = scheduleFrom(`github.event.schedule == '${LATER}'`, [cronLine(DAILY), ""]);
  const base = change.base.replace(ON_SCHEDULE, `${ON_SCHEDULE}${cronLine(LATER)}`);
  assert.deepEqual(judge(t, { ...change, base }).reasons, [
    `schedule change or cost-increasing infrastructure: ${SCHEDULE} at ${change.path}:4 (removed line)`,
  ]);
});

test("a schedule that is unchanged, moves, or runs less often is allowed", (t) => {
  const named = `github.event.schedule == '${DAILY}'`;
  const reindented = `      - cron: "${DAILY}"\n`;
  assertAllowed(judge(t, scheduleFrom(named, [cronLine(DAILY), reindented])));
  assertAllowed(judge(t, scheduleFrom(ANY_SCHEDULE, toCron(LATER))));
  assertAllowed(judge(t, scheduleFrom(ANY_SCHEDULE, toCron("0 3 * * 1"))));
});
