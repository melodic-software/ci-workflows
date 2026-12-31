import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { AgentInvocation } from "#shared/kernel/index.ts";
import { findRepoRoot } from "#shared/runtime/automation-schema.fixture.ts";

import { SHARED_SETTINGS_FILE } from "./harnesses/claude-code/shared-refusals.ts";
import { isolatedSandbox, makeInvocation } from "./harnesses.fixture.ts";
import { claudeCodeDriver } from "./index.ts";
import { prependStandingInstructions } from "./standing-instructions.ts";

// The standards files at the commit that shared-files.json records, so a change there turns
// nothing red here until that commit moves.
const RECORDED = path.join(findRepoRoot(), ".shared-files/standards");
const INSTRUCTIONS_FILE = "components/global-agent-instructions/instructions.md";
const RULE = "Bash(gh release create*)";

// A test folder is outside the read block that a driver requires of a runner.
delete process.env.GITHUB_ACTIONS;
delete process.env.RUNNER_TEMP;

const temporary: string[] = [];
test.after(() => {
  for (const dir of temporary) fs.rmSync(dir, { recursive: true, force: true });
});

function temporaryDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shared-settings-")));
  temporary.push(dir);
  return dir;
}

interface Difference {
  readonly id: string;
  readonly reason: string;
}

// Every way an agent here differs from one on the owner's computer. `cut -` marks what the
// computer gets and a run does not, `add -` the reverse. A difference that is found and not
// listed fails, and so does a listed one that is no longer found.
const LISTED_DIFFERENCES: readonly Difference[] = [
  {
    id: "add - instructions preface",
    reason: "nobody can answer during a run, and the task overrides the standing instructions",
  },
  ...[
    "localhost",
    "*.localhost",
    "0.*.*.*",
    "10.*.*.*",
    "100.*.*.*",
    "127.*.*.*",
    "168.63.129.16",
    "169.254.*.*",
    "169.254.169.254",
    "172.*.*.*",
    "192.168.*.*",
    "*.internal",
    "*.local",
  ].map((host) => ({
    id: `add - refusal WebFetch(domain:${host})`,
    reason: "a runner can reach private and cloud metadata addresses",
  })),
  {
    id: "add - refusal of the run's own files",
    reason: "a run hides its settings and the runner's secrets, and shares standards read-only",
  },
];

// Tool differences. The shared settings declare no tools, so nothing computes these.
const TOOL_DIFFERENCES: readonly Difference[] = [
  { id: "cut - reviewers edit and write", reason: "reviewers read the text of strangers" },
  // Delete this entry when planning issue 302 switches both on.
  {
    id: "cut - subagents and workflows",
    reason: "not switched on for runs yet: planning issue 302",
  },
];

const WORKING_DIR = temporaryDir();

function standardsDirWith(settings: string | undefined): string {
  const dir = temporaryDir();
  if (settings !== undefined) {
    const file = path.join(dir, SHARED_SETTINGS_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, settings);
  }
  return dir;
}

function prepare(overrides: Partial<AgentInvocation>) {
  const tempRootDir = temporaryDir();
  const prepared = claudeCodeDriver.prepareInvocation({
    invocation: makeInvocation({
      sandbox: isolatedSandbox("bwrap"),
      permissionMode: "auto",
      workingDir: WORKING_DIR,
      ...overrides,
    }),
    promptText: "task",
    allowedEffects: ["read-only", "branch-push"],
    tempRootDir,
  });
  try {
    const args = prepared.args ?? [];
    const settingsPath = String(args[args.indexOf("--settings") + 1]);
    const text = fs.readFileSync(settingsPath, "utf8");
    const root = path.dirname(path.dirname(path.dirname(settingsPath)));
    // Each run has its own folder, so it is replaced to make two runs comparable.
    const normalize = (value: string) => value.replaceAll(root, "<run>");
    return {
      args: args.map(normalize),
      settings: JSON.parse(normalize(text)) as {
        permissions: { deny: string[] } & Record<string, unknown>;
      },
    };
  } finally {
    prepared.cleanup();
  }
}

function isRunFileRule(rule: string, standardsDir: string): boolean {
  const target = /^(?:Read|Edit|Write)\(\/(.*)\)$/u.exec(rule)?.[1];
  return (
    target !== undefined &&
    ["<run>/", `${standardsDir}/`, "/etc/environment"].some((own) => target.startsWith(own))
  );
}

function findDifferences(standardsDir: string): string[] {
  const shared = JSON.parse(
    fs.readFileSync(path.join(standardsDir, SHARED_SETTINGS_FILE), "utf8"),
  ) as { permissions: Record<string, unknown> & { deny: string[] } };
  const run = prepare({ standardsDir }).settings.permissions.deny;
  const instructionsFile = path.join(RECORDED, INSTRUCTIONS_FILE);
  const instructions = fs.readFileSync(instructionsFile, "utf8").trim();
  const prompt = prependStandingInstructions("task", instructionsFile);
  return [
    ...(prompt.includes(instructions) ? [] : ["cut - instructions"]),
    ...(prompt.replace(instructions, "") === "task" ? [] : ["add - instructions preface"]),
    ...Object.keys(shared.permissions)
      .filter((key) => key !== "deny")
      .map((key) => `cut - permissions.${key}`),
    ...shared.permissions.deny
      .filter((rule) => !run.includes(rule))
      .map((rule) => `cut - refusal ${rule}`),
    ...new Set(
      run
        .filter((rule) => !shared.permissions.deny.includes(rule))
        .map((rule) =>
          isRunFileRule(rule, standardsDir)
            ? "add - refusal of the run's own files"
            : `add - refusal ${rule}`,
        ),
    ),
  ];
}

function assertParity(found: readonly string[]): void {
  const listed = LISTED_DIFFERENCES.map(({ id }) => id);
  assert.deepEqual(
    {
      unlisted: found.filter((id) => !listed.includes(id)),
      stale: listed.filter((id) => !found.includes(id)),
    },
    { unlisted: [], stale: [] },
  );
}

const recordedSettings = () => fs.readFileSync(path.join(RECORDED, SHARED_SETTINGS_FILE), "utf8");

test("a run gets what the owner's computer gets, apart from the listed differences", () => {
  assertParity(findDifferences(standardsDirWith(recordedSettings())));
  for (const { reason } of [...LISTED_DIFFERENCES, ...TOOL_DIFFERENCES]) assert.ok(reason);
});

test("the parity check fails for a difference that is not listed", () => {
  const settings = JSON.parse(recordedSettings());
  settings.permissions.ask = ["Bash(git push*)"];
  const found = findDifferences(standardsDirWith(JSON.stringify(settings)));
  assert.throws(() => assertParity(found), /cut - permissions\.ask/u);
  assert.throws(() => assertParity([...found, "add - refusal Bash"]), /add - refusal Bash/u);
});

test("a shared refusal reaches the settings of a run", () => {
  const standardsDir = standardsDirWith(JSON.stringify({ permissions: { deny: [RULE] } }));
  assert.ok(prepare({ standardsDir }).settings.permissions.deny.includes(RULE));
});

const JOB_TOOLS: Readonly<Record<string, Partial<AgentInvocation>>> = {
  "read and search": { allowedTools: ["read", "search"] },
  "read and search with web": {
    tools: ["Read", "Grep", "Glob", "WebFetch", "WebSearch"],
    allowedTools: ["Read", "Grep", "Glob"],
  },
  "spec verification": {
    tools: ["Read", "Grep", "Glob", "Bash"],
    allowedTools: ["Read", "Grep", "Glob", "Bash"],
  },
  "implementation, unblocking, simplification and tidying": {
    tools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash", "Skill", "Agent"],
    allowedTools: ["Read", "Grep", "Glob", "Edit", "Write", "Bash", "Skill", "Agent"],
  },
  "readonly-inspect": { allowedTools: [], toolProfile: "readonly-inspect" },
  "readonly-verify": { allowedTools: [], toolProfile: "readonly-verify" },
  "readonly-research": { allowedTools: [], toolProfile: "readonly-research" },
  "workspace-edit": { allowedTools: [], toolProfile: "workspace-edit" },
};

test("shared settings give no job a tool or permission, only refusals", () => {
  const standardsDir = standardsDirWith(undefined);
  const file = path.join(standardsDir, SHARED_SETTINGS_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (settings: unknown) => fs.writeFileSync(file, JSON.stringify(settings));
  for (const [job, tools] of Object.entries(JOB_TOOLS)) {
    // A refusal that the run already has stands for the file without the shared list.
    write({ permissions: { deny: ["Agent(web-fetch)"] } });
    const before = prepare({ ...tools, standardsDir });
    write({
      model: "other",
      sandbox: { enabled: false },
      permissions: { allow: ["Bash"], defaultMode: "bypassPermissions", deny: [RULE] },
    });
    const after = prepare({ ...tools, standardsDir });
    assert.deepEqual(after.args, before.args, job);
    assert.deepEqual(
      after.settings,
      {
        ...before.settings,
        permissions: {
          ...before.settings.permissions,
          deny: after.settings.permissions.deny,
        },
      },
      job,
    );
    assert.deepEqual(
      after.settings.permissions.deny.filter((rule) => rule !== RULE),
      before.settings.permissions.deny,
      job,
    );
  }
});

test("a missing or broken shared file stops the run and is named", () => {
  const broken = [
    undefined,
    "{",
    "null",
    "{}",
    '{"permissions":{"deny":[]}}',
    '{"permissions":{"deny":"Bash"}}',
    '{"permissions":{"deny":[1]}}',
  ];
  for (const settings of broken) {
    const standardsDir = standardsDirWith(settings);
    assert.throws(
      () => prepare({ standardsDir }),
      (error: Error & { code?: string }) =>
        error.code === "SHARED_REFUSALS_UNREADABLE" &&
        error.message.includes(path.join(standardsDir, SHARED_SETTINGS_FILE)),
      String(settings),
    );
  }
});
