import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { loadConfig } from "#automation-core/config";
import workflowYaml from "#scripts/workflow-yaml";

import {
  artifactNames,
  deleteEvidence,
  graceDays,
  githubClient,
  LOOKBACK_DAYS,
  summary,
} from "./delete.mjs";

const NOW = Date.parse("2026-06-30T12:00:00Z");
const DAY = 86_400_000;
const ago = (days) => new Date(NOW - days * DAY).toISOString();

const closed = (number, days, extra = {}) => ({
  number,
  state: "closed",
  closed_at: ago(days),
  updated_at: ago(days),
  merged_at: null,
  ...extra,
});
const recording = (id, name, extra = {}) => ({ id, name, expired: false, ...extra });

function fake({ pulls, artifacts = [], current = {}, fail = {} }) {
  const calls = [];
  const deleted = [];
  const sorted = [...pulls].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  const github = async (method, apiPath) => {
    calls.push(`${method} ${apiPath}`);
    const url = new URL(apiPath, "https://api.test");
    const failure = fail[`${method} ${url.pathname.replace("/repos/o/r", "")}`];
    if (failure) throw Object.assign(new Error(failure.message ?? "failed"), failure);
    const page = Number(url.searchParams.get("page"));
    const slice = (items) => items.slice((page - 1) * 100, page * 100);
    if (url.pathname === "/repos/o/r/pulls") return slice(sorted);
    if (url.pathname === "/repos/o/r/actions/artifacts") {
      const name = url.searchParams.get("name");
      assert.ok(name, "artifacts are only listed by name");
      return { artifacts: slice(artifacts.filter((a) => a.name === name)) };
    }
    const number = Number(url.pathname.split("/").at(-1));
    if (method === "DELETE") {
      deleted.push(number);
      return null;
    }
    return current[number] ?? pulls.find((p) => p.number === number);
  };
  return { github, calls, deleted };
}

async function run(world, { days = 7, dryRun = false, now = NOW } = {}) {
  const api = fake(world);
  const result = await deleteEvidence({
    github: api.github,
    repo: "o/r",
    days,
    dryRun,
    now,
    log: () => {},
  });
  return { ...api, ...result };
}

const one = (number) => recording(number * 10, `pr-${number}-evidence`);

test("only a pull request closed at least the grace period ago loses its recordings", async () => {
  const pulls = [
    { number: 1, state: "open", closed_at: null, updated_at: ago(8) },
    closed(2, 6),
    closed(3, 7),
    closed(4, 8, { merged_at: ago(8) }),
  ];
  const result = await run({ pulls, artifacts: [1, 2, 3, 4].map(one) });
  assert.deepEqual(result.deleted, [30, 40]);
  assert.deepEqual(result.left, []);
});

test("the state is read again just before deleting: reopened and reclosed are kept", async () => {
  const result = await run({
    pulls: [closed(1, 8), closed(2, 8)],
    artifacts: [one(1), one(2)],
    current: { 1: { number: 1, state: "open", closed_at: null }, 2: closed(2, 1) },
  });
  assert.deepEqual(result.deleted, []);
  assert.equal(result.calls.filter((c) => /\/pulls\/\d+$/.test(c)).length, 2);
});

test("a grace period of 0 deletes for a pull request that has just closed", async () => {
  const result = await run({ pulls: [closed(1, 0)], artifacts: [one(1)] }, { days: 0 });
  assert.deepEqual(result.deleted, [10]);
});

test("every name is found, and all artifacts of one name across pages", async () => {
  assert.deepEqual(artifactNames(5), [
    "pr-5-evidence",
    "pr-5-evidence.webm",
    "pr-5-evidence.mp4",
    "pr-5-evidence.png",
    "pr-5-evidence.jpg",
  ]);
  const many = Array.from({ length: 101 }, (_, i) => recording(i + 1, "pr-5-evidence.webm"));
  const others = artifactNames(5).map((name, i) => recording(200 + i, name));
  const expired = recording(300, "pr-5-evidence", { expired: true });
  const result = await run({ pulls: [closed(5, 8)], artifacts: [...many, ...others, expired] });
  assert.equal(result.deleted.length, 106);
  assert.ok(!result.deleted.includes(300));
});

test("404 is fine, and one failed deletion does not stop the others and is named", async () => {
  const result = await run({
    pulls: [closed(1, 8), closed(2, 9), closed(3, 10)],
    artifacts: [one(1), one(2), one(3)],
    fail: {
      "DELETE /actions/artifacts/10": { status: 404 },
      "DELETE /actions/artifacts/20": { status: 500, message: "boom" },
    },
  });
  assert.deepEqual(result.deleted, [30]);
  assert.deepEqual(result.left, ["#2 pr-2-evidence (artifact 20): not deleted (boom)"]);
  assert.match(summary(result, false), /## Left \(1\)/u);
});

test("a failed listing or read is named and does not stop the others", async () => {
  const result = await run({
    pulls: [closed(1, 8), closed(2, 9)],
    artifacts: [one(1), one(2)],
    fail: { "GET /pulls/1": { status: 500 } },
  });
  assert.deepEqual(result.deleted, [20]);
  assert.match(result.left[0], /^#1 pr-1-evidence .*pull request not read/u);
});

test("a rate limit ends the run and names what was not finished", async () => {
  const result = await run({
    pulls: [closed(1, 8), closed(2, 9), closed(3, 10)],
    artifacts: [one(1), one(2), one(3)],
    fail: { "DELETE /actions/artifacts/20": { name: "RateLimitStop", message: "limit" } },
  });
  assert.deepEqual(result.deleted, [10]);
  assert.deepEqual(result.left, [
    "#2 pr-2-evidence (artifact 20): rate limit",
    "limit. Not finished: #2 #3",
  ]);
});

test("a later run repairs missed days, up to the look-back", async () => {
  const pulls = [closed(1, 7 + LOOKBACK_DAYS), closed(2, 8 + LOOKBACK_DAYS)];
  const result = await run({ pulls, artifacts: [one(1), one(2)] });
  assert.deepEqual(result.deleted, [10]);
});

test("a dry run reports and deletes nothing", async () => {
  const result = await run({ pulls: [closed(1, 8)], artifacts: [one(1)] }, { dryRun: true });
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.done, ["#1 pr-1-evidence (artifact 10)"]);
  assert.match(summary(result, true), /Dry run: would delete 1/u);
  const github = githubClient({ token: "t", dryRun: true });
  await assert.rejects(github("DELETE", "/x"), /dry-run refuses/u);
});

test("a week of 700 closed pull requests costs five lookups each plus the list pages", async (t) => {
  const pulls = Array.from({ length: 2100 }, (_, i) => closed(i + 1, (i + 0.5) / 100));
  const result = await run({ pulls });
  const lists = result.calls.filter((c) => c.includes("/pulls?")).length;
  assert.equal(result.pulls, 700);
  assert.equal(result.calls.length - lists, 700 * 5);
  assert.equal(lists, 15);
  t.diagnostic(`${result.calls.length} calls`);
});

test("a repository's setting replaces the default", () => {
  const version = { schemaVersion: 1 };
  const days = (config) => graceDays(JSON.stringify(loadConfig(config).evidence));
  assert.equal(days({ ...version, evidence: { gracePeriodDays: 0 } }), 0);
  assert.equal(days(version), loadConfig(version).evidence.gracePeriodDays);
  for (const bad of ["{}", '{"gracePeriodDays":91}', '{"gracePeriodDays":"7"}']) {
    assert.throws(() => graceDays(bad), /whole number/u);
  }
});

test("only the deleting job can write, the schedule deletes and a manual start reports", () => {
  const root = path.join(import.meta.dirname, "../../..");
  const parse = (file) => workflowYaml.parseWorkflow(readFileSync(path.join(root, file), "utf8"));
  const called = parse(".github/workflows/maintenance-delete-evidence.yml");
  assert.deepEqual(called.jobs["delete-evidence"].permissions, {
    actions: "write",
    "pull-requests": "read",
  });
  assert.deepEqual(called.jobs["read-evidence-settings"].permissions, { contents: "read" });
  assert.match(called.jobs["read-evidence-settings"].if, /WORKFLOWS_DISABLED/u);
  assert.equal(called.on.workflow_call.inputs["dry-run"].default, true);
  const caller = parse(".github/workflows/maintenance-delete-evidence-caller.yml");
  assert.equal(caller.on.workflow_dispatch.inputs["dry-run"].default, true);
  assert.equal(
    caller.jobs["maintenance-delete-evidence"].with["dry-run"],
    "${{ github.event_name != 'schedule' && inputs.dry-run }}",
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
    pace: async () => {},
    fetchImpl: async () => answers.shift(),
  });
  assert.equal(await github("DELETE", "/repos/o/r/actions/artifacts/1"), null);
  await assert.rejects(github("DELETE", "/repos/o/r/actions/artifacts/2"), { status: 404 });
});
