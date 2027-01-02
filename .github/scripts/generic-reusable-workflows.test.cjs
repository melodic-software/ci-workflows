"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

require("./use-text-rules-fixture.cjs");

const REPO_ROOT = path.join(__dirname, "../..");
const loadEsm = (relPath) => import(pathToFileURL(path.join(REPO_ROOT, relPath)).href);

const GENERIC_WORKFLOWS = [
  "intake-label-outside-actor-activity.yml",
  "maintenance-file-recurring-issues.yml",
];

test("the promoted generic reusable workflows enforce <= 7 inputs and zero fromJSON", () => {
  for (const name of GENERIC_WORKFLOWS) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", name), "utf8");
    const wf = parseWorkflow(raw);
    const inputs = wf.on?.workflow_call?.inputs ?? {};
    const keys = Object.keys(inputs);
    assert.ok(keys.length <= 7, `${name} has ${keys.length} inputs (max 7): ${keys.join(", ")}`);
    assert.doesNotMatch(
      raw,
      /\bfromJSON\s*\(/u,
      `${name} must not use fromJSON in workflow expressions`,
    );
  }
});

test("the dead suppression check is due on Sundays and on every run that is not scheduled", () => {
  const workflow = parseWorkflow(
    fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/maintenance-file-recurring-issues.yml"),
      "utf8",
    ),
  );
  const script = workflow.jobs["file-recurring-issues"].steps.find(({ id }) => id === "week").run;
  const isDue = (eventName, weekday) => {
    const dir = makeTemporaryDirectory("weekly-run-");
    const output = path.join(dir, "output");
    fs.writeFileSync(output, "");
    fs.writeFileSync(path.join(dir, "date"), `#!/usr/bin/env bash\necho ${weekday}\n`, {
      mode: 0o755,
    });
    execFileSync("bash", ["-euo", "pipefail", "-c", script], {
      env: {
        ...process.env,
        EVENT_NAME: eventName,
        GITHUB_OUTPUT: output,
        PATH: `${dir}:${process.env.PATH}`,
      },
    });
    return fs.readFileSync(output, "utf8") === "is-weekly-run=true\n";
  };
  assert.equal(isDue("schedule", 7), true);
  assert.equal(isDue("schedule", 6), false);
  assert.equal(isDue("workflow_dispatch", 3), true);
});

test("label-outside-actor shouldProcessEvent replaces workflow fromJSON expression cleanly", async () => {
  const { shouldProcessEvent } = await loadEsm(".github/actions/label-outside-actor/flag.mjs");
  assert.equal(
    shouldProcessEvent(
      "issues",
      {
        action: "opened",
        sender: { id: 99, type: "User" },
        issue: { user: { id: 99 }, author_association: "NONE" },
      },
      "org/repo",
    ),
    true,
  );
  assert.equal(
    shouldProcessEvent(
      "issues",
      {
        action: "opened",
        sender: { id: 1, type: "User" },
        issue: { user: { id: 1 }, author_association: "MEMBER" },
      },
      "org/repo",
    ),
    false,
  );
  assert.equal(
    shouldProcessEvent(
      "issues",
      {
        action: "unlabeled",
        label: { name: "security: outside-actor" },
        sender: { id: 99, type: "User" },
      },
      "org/repo",
    ),
    true,
  );
  assert.equal(
    shouldProcessEvent(
      "issues",
      { action: "unlabeled", label: { name: "bug" }, sender: { id: 99, type: "User" } },
      "org/repo",
    ),
    false,
  );
});

test("label-outside-actor says a person is no member only when the event shows it", async () => {
  const { commentBody, readEvent } = await loadEsm(".github/actions/label-outside-actor/flag.mjs");
  const bodyFor = (senderId) =>
    commentBody(
      readEvent("issues", {
        action: "edited",
        sender: { id: senderId, type: "User" },
        issue: { number: 7, user: { id: 99 }, author_association: "NONE" },
      }),
    );
  assert.match(bodyFor(99), /is neither an organization member nor on/u);
  assert.doesNotMatch(bodyFor(98), /neither an organization member/u);
  assert.match(bodyFor(98), /is not on the trusted-actor list/u);
});

test("file-recurring-issues files due items and skips covered or future rows", async () => {
  const { fileDue } = await loadEsm(".github/actions/file-recurring-issues/file-due.mjs");
  const calls = [];
  const call = async (method, apiPath, body) => {
    calls.push({ method, apiPath, body });
    if (method === "GET" && apiPath.includes("/issues?")) return [];
    if (method === "GET" && apiPath.includes("/labels/")) return { name: "recurring" };
    if (method === "POST" && apiPath.endsWith("/issues")) {
      return { number: 42, type: { name: "Task" } };
    }
    return null;
  };
  const results = await fileDue({
    standardsDir: process.env.STANDARDS_DIR,
    schedule: {
      items: [
        { id: "audit-a", title: "Audit A", cadence: "monthly", next_due: "2026-12-01" },
        { id: "audit-b", title: "Audit B", cadence: "monthly", next_due: "2027-01-15" },
      ],
    },
    today: "2026-12-16",
    call,
    repo: "org/repo",
    wait: async () => {},
  });
  const byId = new Map(results.map((r) => [r.id, r]));
  assert.equal(byId.get("audit-a")?.outcome, "filed");
  assert.equal(byId.get("audit-a")?.issue, 42);
  assert.equal(byId.get("audit-b")?.outcome, "not-due");
  const { body } = calls.find(({ method }) => method === "POST");
  assert.match(
    body.body,
    /^## Summary\n\nThe recurring check "Audit A" .+2026-12-01.+\n\n## Motivation\n\n.+\n\n## Context\n\n/u,
  );
  assert.match(body.body, /^<!-- recurring-schedule id=audit-a -->$/mu);
});

for (const [user, outcome] of [
  [{ login: "github-actions[bot]", type: "Bot" }, "covered"],
  [{ login: "stranger", type: "User" }, "filed"],
]) {
  test(`file-recurring-issues reports a row as ${outcome} when ${user.login} wrote its marker`, async () => {
    const { fileDue } = await loadEsm(".github/actions/file-recurring-issues/file-due.mjs");
    const call = async (method, apiPath) => {
      if (method === "POST") return { number: 42, type: { name: "Task" } };
      return apiPath.includes("/issues?")
        ? [{ number: 7, user, body: "<!-- recurring-schedule id=audit-a -->" }]
        : { name: "recurring" };
    };
    const [result] = await fileDue({
      schedule: {
        items: [{ id: "audit-a", title: "Audit A", cadence: "monthly", next_due: "2026-12-01" }],
      },
      today: "2026-12-16",
      call,
      repo: "org/repo",
      wait: async () => {},
      standardsDir: process.env.STANDARDS_DIR,
    });
    assert.equal(result.outcome, outcome);
  });
}

test("file-recurring-issues supports per-row, schedule-level, and workflow-input digest mode with zero GitHub API calls", async () => {
  const { fileDue, main, summarize } = await loadEsm(
    ".github/actions/file-recurring-issues/file-due.mjs",
  );
  const throwingCall = async () => {
    throw new Error("GitHub Issues API must not be called when all due rows are digested");
  };

  const perRow = await fileDue({
    standardsDir: process.env.STANDARDS_DIR,
    schedule: {
      items: [
        {
          id: "model-release-recheck",
          title: "Model release recheck",
          cadence: "monthly",
          next_due: "2026-12-01",
          outputMode: "digest",
          notes: "Check upstream model releases",
        },
        { id: "future-row", title: "Future row", cadence: "monthly", next_due: "2027-02-01" },
      ],
    },
    today: "2026-12-16",
    call: throwingCall,
    repo: "org/repo",
    wait: async () => {},
  });
  assert.equal(perRow.find((r) => r.id === "model-release-recheck")?.outcome, "digested");
  assert.equal(perRow.find((r) => r.id === "future-row")?.outcome, "not-due");

  const scheduleLevel = await fileDue({
    standardsDir: process.env.STANDARDS_DIR,
    schedule: {
      outputMode: "digest",
      items: [
        { id: "drift-check", title: "Drift check", cadence: "weekly", next_due: "2026-12-10" },
      ],
    },
    today: "2026-12-16",
    call: throwingCall,
    repo: "org/repo",
    wait: async () => {},
  });
  assert.equal(scheduleLevel[0]?.outcome, "digested");

  const inputLevel = await fileDue({
    standardsDir: process.env.STANDARDS_DIR,
    schedule: {
      items: [
        { id: "version-check", title: "Version check", cadence: "weekly", next_due: "2026-12-10" },
      ],
    },
    today: "2026-12-16",
    outputMode: "digest",
    call: throwingCall,
    repo: "org/repo",
    wait: async () => {},
  });
  assert.equal(inputLevel[0]?.outcome, "digested");

  const summary = summarize(perRow);
  assert.equal(summary.digested, 1);
  assert.equal(summary.filed, 0);
  assert.match(summary.markdown, /^#### Recurring Schedule Async Digest$/mu);
  assert.match(summary.markdown, /\| `model-release-recheck` \| Model release recheck \|/u);
  const digestJson = JSON.parse(/```json\n([\s\S]+?)\n```/u.exec(summary.markdown)[1]);
  assert.equal(digestJson.kind, "recurring-schedule-digest");
  assert.equal(digestJson.digestedCount, 1);
  assert.equal(digestJson.items[0].id, "model-release-recheck");

  const dir = makeTemporaryDirectory("recurring-digest-main-");
  const schedulePath = path.join(dir, "schedule.json");
  const summaryPath = path.join(dir, "summary.md");
  fs.writeFileSync(
    schedulePath,
    JSON.stringify({
      items: [
        {
          id: "model-release-recheck",
          title: "Model release recheck",
          cadence: "monthly",
          next_due: "2026-12-01",
          outputMode: "digest",
        },
      ],
    }),
  );
  const logs = [];
  const code = await main({
    argv: [schedulePath],
    env: { TODAY: "2026-12-16", REPOSITORY: "org/repo", GITHUB_STEP_SUMMARY: summaryPath },
    call: throwingCall,
    log: (msg) => logs.push(msg),
    wait: async () => {},
  });
  assert.equal(code, 0);
  assert.match(logs.at(-1), /digested 1/u);
  assert.match(fs.readFileSync(summaryPath, "utf8"), /Recurring Schedule Async Digest/u);
});

test("file-recurring-issues handles mixed digest and issue schedules with precedence row -> schedule -> input -> issue", async () => {
  const { fileDue } = await loadEsm(".github/actions/file-recurring-issues/file-due.mjs");
  const calls = [];
  const call = async (method, apiPath, body) => {
    calls.push({ method, apiPath, body });
    if (method === "GET" && apiPath.includes("/issues?")) return [];
    if (method === "GET" && apiPath.includes("/labels/")) return { name: "recurring" };
    if (method === "POST" && apiPath.endsWith("/issues")) {
      return { number: 77, type: { name: "Task" } };
    }
    return null;
  };
  const results = await fileDue({
    standardsDir: process.env.STANDARDS_DIR,
    schedule: {
      outputMode: "digest",
      items: [
        {
          id: "inherits-schedule-digest",
          title: "Inherits schedule digest",
          cadence: "monthly",
          next_due: "2026-12-01",
        },
        {
          id: "overrides-to-issue",
          title: "Overrides to issue",
          cadence: "monthly",
          next_due: "2026-12-01",
          outputMode: "issue",
        },
      ],
    },
    today: "2026-12-16",
    outputMode: "issue",
    call,
    repo: "org/repo",
    wait: async () => {},
  });
  const byId = new Map(results.map((r) => [r.id, r]));
  assert.equal(byId.get("inherits-schedule-digest")?.outcome, "digested");
  assert.equal(byId.get("overrides-to-issue")?.outcome, "filed");
  assert.equal(byId.get("overrides-to-issue")?.issue, 77);
  const created = calls.filter((c) => c.method === "POST" && c.apiPath.endsWith("/issues"));
  assert.equal(created.length, 1);
  assert.equal(created[0].body.title, "Overrides to issue");
});

test("file-recurring-issues rejects invalid row, schedule, and input outputMode values cleanly", async () => {
  const { fileDue } = await loadEsm(".github/actions/file-recurring-issues/file-due.mjs");
  const throwingCall = async () => {
    throw new Error("no API calls should be made for invalid outputMode");
  };

  const badRow = await fileDue({
    standardsDir: process.env.STANDARDS_DIR,
    schedule: {
      items: [
        {
          id: "bad-mode-row",
          title: "Bad mode row",
          cadence: "monthly",
          next_due: "2026-12-01",
          outputMode: "email",
        },
      ],
    },
    today: "2026-12-16",
    call: throwingCall,
    repo: "org/repo",
    wait: async () => {},
  });
  assert.equal(badRow[0]?.outcome, "failed");
  assert.match(badRow[0]?.reason, /outputMode must be "digest" or "issue"/u);

  const badSchedule = await fileDue({
    standardsDir: process.env.STANDARDS_DIR,
    schedule: {
      outputMode: "webhook",
      items: [{ id: "ok-row", title: "OK row", cadence: "monthly", next_due: "2026-12-01" }],
    },
    today: "2026-12-16",
    call: throwingCall,
    repo: "org/repo",
    wait: async () => {},
  });
  assert.equal(badSchedule[0]?.outcome, "failed");
  assert.match(badSchedule[0]?.reason, /schedule outputMode must be "digest" or "issue"/u);

  const badInput = await fileDue({
    standardsDir: process.env.STANDARDS_DIR,
    schedule: {
      items: [{ id: "ok-row", title: "OK row", cadence: "monthly", next_due: "2026-12-01" }],
    },
    today: "2026-12-16",
    outputMode: "slack",
    call: throwingCall,
    repo: "org/repo",
    wait: async () => {},
  });
  assert.equal(badInput[0]?.outcome, "failed");
  assert.match(badInput[0]?.reason, /output-mode must be "digest" or "issue"/u);
});
