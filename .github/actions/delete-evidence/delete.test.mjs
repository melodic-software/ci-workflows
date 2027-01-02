import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { loadConfig } from "#automation-core/config";
import workflowYaml from "#scripts/workflow-yaml";

import { deleteEvidence, githubClient, retentionDaysAfterClose, summary } from "./delete.mjs";

const NOW = Date.parse("2026-06-30T12:00:00Z");
const DAY = 86_400_000;

const closed = (days) => ({ state: "closed", closed_at: new Date(NOW - days * DAY).toISOString() });
const open = { state: "open", closed_at: null };
const artifact = (id, name, extra = {}) => ({ id, name, expired: false, ...extra });
const one = (number) => artifact(number * 10, `pr-${number}-evidence`);

function fake({ pulls = {}, artifacts, fail = {} }) {
  const calls = [];
  const deleted = [];
  const github = async (method, apiPath) => {
    calls.push(`${method} ${apiPath}`);
    const url = new URL(apiPath, "https://api.test");
    const route = url.pathname.replace("/repos/o/r", "");
    const failure = fail[`${method} ${route}`];
    if (failure) throw Object.assign(new Error(failure.message ?? "failed"), failure);
    if (route === "/actions/artifacts") {
      const page = Number(url.searchParams.get("page"));
      return { artifacts: artifacts.slice((page - 1) * 100, page * 100) };
    }
    if (method === "DELETE") {
      deleted.push(Number(route.split("/").at(-1)));
      return null;
    }
    return pulls[route.split("/").at(-1)];
  };
  return { github, calls, deleted };
}

async function run(world, { days = 7, dryRun = false } = {}) {
  const api = fake(world);
  const result = await deleteEvidence({
    github: api.github,
    repo: "o/r",
    days,
    dryRun,
    now: NOW,
    log: () => {},
  });
  return { ...api, ...result };
}

test("only evidence of a pull request closed at least the set number of days ago is deleted", async () => {
  const pulls = { 1: open, 2: closed(6), 3: closed(7), 4: closed(400) };
  const result = await run({ pulls, artifacts: [1, 2, 3, 4].map(one) });
  assert.deepEqual(result.deleted, [30, 40]);
  assert.deepEqual(result.left, []);
});

test("a setting of 0 deletes for a pull request that has just closed", async () => {
  const result = await run({ pulls: { 1: closed(0) }, artifacts: [one(1)] }, { days: 0 });
  assert.deepEqual(result.deleted, [10]);
});

test("all evidence of a pull request is deleted, from every push, name and page", async () => {
  const names = ["", ".webm", ".mp4", ".png", ".jpg"].map((suffix) => `pr-5-evidence${suffix}`);
  const artifacts = [
    artifact(1, "pr-5-evidence.webm"),
    ...Array.from({ length: 99 }, (_, i) => artifact(1000 + i, "coverage")),
    artifact(1, "pr-5-evidence.webm"),
    ...names.map((name, i) => artifact(2 + i, name)),
    artifact(7, "pr-5-evidence.webm", { expired: true }),
    artifact(8, "pr-5-evidence.zip"),
    artifact(9, "my-pr-5-evidence"),
  ];
  const result = await run({ pulls: { 5: closed(8) }, artifacts });
  assert.deepEqual(result.deleted, [1, 2, 3, 4, 5, 6]);
  assert.equal(result.calls.filter((c) => c.endsWith("/pulls/5")).length, 1);
});

test("every name that publish-evidence gives is found", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "evidence-names-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const published = [["a.webm"], ["a.mp4"], ["a.png"], ["a.jpg"], ["a.jpeg"], ["a.png", "b.png"]];
  const artifacts = published.map((files, id) => {
    const handover = mkdtempSync(path.join(root, "handover-"));
    for (const file of files) writeFileSync(path.join(handover, file), "x");
    const output = path.join(root, `output-${id}`);
    const staged = spawnSync(
      "bash",
      [path.join(import.meta.dirname, "../publish-evidence/evidence.sh"), "stage"],
      {
        env: {
          PATH: process.env.PATH,
          PR_NUMBER: "5",
          HANDOVER_DIR: handover,
          SETTINGS: '{"retentionDays":90}',
          GITHUB_OUTPUT: output,
          RUNNER_TEMP: root,
        },
      },
    );
    assert.equal(staged.status, 0);
    return artifact(id, /^name=(.*)$/mu.exec(readFileSync(output, "utf8"))[1]);
  });
  const result = await run({ pulls: { 5: closed(8) }, artifacts });
  assert.equal(result.done.length, published.length);
});

test("404 is fine, and one failed deletion does not stop the others and is named", async () => {
  const result = await run({
    pulls: { 1: closed(8), 2: closed(9), 3: closed(10) },
    artifacts: [one(1), one(2), one(3)],
    fail: {
      "DELETE /actions/artifacts/10": { status: 404 },
      "DELETE /actions/artifacts/20": { status: 500, message: "boom" },
    },
  });
  assert.deepEqual(result.deleted, [30]);
  assert.equal(result.done.length, 2);
  assert.deepEqual(result.left, ["#2 pr-2-evidence (artifact 20): not deleted (boom)"]);
  assert.match(summary(result, false), /## Left \(1\)/u);
});

test("a pull request that cannot be read keeps its evidence and does not stop the others", async () => {
  const result = await run({
    pulls: { 2: closed(9) },
    artifacts: [one(1), one(2)],
    fail: { "GET /pulls/1": { status: 500 } },
  });
  assert.deepEqual(result.deleted, [20]);
  assert.match(result.left[0], /^#1 pr-1-evidence .*pull request not read/u);
});

test("a dry run reports and deletes nothing", async () => {
  const world = { pulls: { 1: closed(8) }, artifacts: [one(1)] };
  const result = await run(world, { dryRun: true });
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.done, ["#1 pr-1-evidence (artifact 10)"]);
  assert.match(summary(result, true), /Dry run: would delete 1/u);
  const github = githubClient({ token: "t", dryRun: true });
  await assert.rejects(github("DELETE", "/x"), /dry-run refuses/u);
});

test("calls: one for each 100 artifacts, one for each pull request with evidence, one for each deletion", async () => {
  const artifacts = [
    ...Array.from({ length: 16_700 }, (_, i) => artifact(i + 1000, "coverage")),
    one(1),
    one(2),
  ];
  const result = await run({ pulls: { 1: closed(8), 2: open }, artifacts });
  assert.equal(result.calls.length, 168 + 2 + 1);
});

test("a repository's setting replaces the default", () => {
  const version = { schemaVersion: 1 };
  const days = (config) => retentionDaysAfterClose(JSON.stringify(loadConfig(config).evidence));
  assert.equal(days({ ...version, evidence: { retentionDaysAfterClose: 0 } }), 0);
  assert.equal(days(version), loadConfig(version).evidence.retentionDaysAfterClose);
  for (const bad of ["{}", '{"retentionDaysAfterClose":91}', '{"retentionDaysAfterClose":"7"}']) {
    assert.throws(() => retentionDaysAfterClose(bad), /whole number/u);
  }
});

test("the job reads the settings of the default branch, the schedule deletes and a manual start reports", () => {
  const root = path.join(import.meta.dirname, "../../..");
  const parse = (file) => workflowYaml.parseWorkflow(readFileSync(path.join(root, file), "utf8"));
  const called = parse(".github/workflows/maintenance-delete-evidence.yml");
  const job = called.jobs["delete-evidence"];
  assert.deepEqual(Object.keys(called.jobs), ["delete-evidence"]);
  assert.deepEqual(job.permissions, {
    actions: "write",
    contents: "read",
    "pull-requests": "read",
  });
  assert.match(job.if, /WORKFLOWS_DISABLED/u);
  const stepUsing = (name) => job.steps.find(({ uses }) => uses.includes(name));
  assert.match(
    stepUsing("actions/checkout@").with.ref,
    /github\.event\.repository\.default_branch/u,
  );
  assert.match(stepUsing("/delete-evidence").with.settings, /steps\.config\.outputs\.evidence/u);
  assert.equal(called.on.workflow_call.inputs["dry-run"].default, true);
  const caller = parse(".github/workflows/maintenance-delete-evidence-caller.yml");
  assert.equal(caller.on.workflow_dispatch.inputs["dry-run"].default, true);
  assert.match(
    caller.jobs["maintenance-delete-evidence"].with["dry-run"],
    /github\.event_name != 'schedule' && inputs\.dry-run/u,
  );
  const script = spawnSync(process.execPath, [path.join(import.meta.dirname, "delete.mjs")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.equal(script.status, 1);
});

test("through the shared client, a 204 and a 404 both count as deleted", async () => {
  const answers = [204, 404].map((status) => new Response(null, { status }));
  const github = githubClient({
    token: "t",
    dryRun: false,
    fetchImpl: async () => answers.shift(),
  });
  assert.equal(await github("DELETE", "/repos/o/r/actions/artifacts/1"), null);
  await assert.rejects(github("DELETE", "/repos/o/r/actions/artifacts/2"), { status: 404 });
});
