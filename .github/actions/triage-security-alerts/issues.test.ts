import assert from "node:assert/strict";
import { test } from "node:test";

import { normalize, readSarif } from "./alerts.ts";
import { type Issue, plan } from "./issues.ts";

const repo = "company/project";
const bot = "triage[bot]";
const base = { repo, bot, private: true, source: "secret-scanning" as const };
const payload = {
  number: 31,
  state: "open",
  secret_type: "github_personal_access_token",
  created_at: "2026-01-02T00:00:00Z",
  validity: "active",
};
const secret = normalize("secret-scanning", payload);
const marker = "<!-- security-triage:v1 repo=company/project source=secret-scanning -->";
const existing: Issue = {
  number: 12,
  state: "open",
  body: marker,
  labels: [{ name: "recurring" }],
  user: { login: bot, type: "Bot" },
};
const decide = (issues: Issue[], alerts = secret) => plan({ ...base, issues, alerts });
test("only a single exact marker on an open app issue identifies the target", () => {
  const first = decide([]);
  assert.equal(first.action, "create");
  if (first.action !== "create") return;
  assert.equal(first.body.split("\n")[0], marker);
  for (const spoof of [
    { body: "", title: first.title },
    { user: { login: "other[bot]", type: "Bot" } },
    { pull_request: {} },
    { state: "closed" },
    { body: `quote\n${marker}` },
    { body: `${marker} extra` },
    { body: `${marker}\n${marker}` },
    { body: marker.replace("project", "sibling") },
    { body: marker.replace("scanning", "scanner") },
  ])
    assert.equal(decide([{ ...existing, ...spoof }]).action, "create");
  assert.equal(decide([existing, { ...existing, number: 18 }]).action, "conflict");
  assert.equal(decide([{ ...existing, labels: [] }]).action, "conflict");
});

test("update in place only on changed normalized content, close only a matching issue", () => {
  const second = normalize("secret-scanning", { ...payload, number: 3 });
  const update = decide([existing], [...secret, ...second]);
  assert.equal(update.action, "update");
  if (update.action !== "update") return;
  assert.equal(update.number, 12);
  assert.equal(
    decide([{ ...existing, body: update.body }], [...second, ...secret, ...secret]).action,
    "unchanged",
  );
  assert.equal(decide([{ ...existing, body: update.body }]).action, "update");
  assert.equal(decide([existing], []).action, "close");
  assert.equal(decide([], []).action, "unchanged");
});
test("secret metadata is closed over safe values even for hostile payloads", () => {
  const attack = "<!-- --> @team ![x](https://evil)\r\n::error::\u0000";
  for (const injected of [
    attack,
    `ghp_${"x".repeat(40)}`,
    "A9pZ7xtw8KJr0qW3Euv0B21hYz",
    "short-match",
  ]) {
    const data = {
      ...payload,
      secret: injected,
      locations: [{ snippet: injected }],
      html_url: injected,
      secret_type: injected,
      secret_type_display_name: injected,
      validity: injected,
      created_at: injected,
    };
    const output = JSON.stringify(decide([], normalize("secret-scanning", data)));
    for (const unsafe of [injected, "@team", "::error::", "evil", "ghp_"])
      assert.ok(!output.includes(unsafe));
    assert.match(output, /https:\/\/github.com\/company\/project\/security\/secret-scanning\/31/u);
  }
  assert.match(JSON.stringify(decide([])), /github_personal_access_token.*active.*2026-01-02/u);
});

test("classify exactly by tool and never accept free text as a link or label", () => {
  const alert = {
    number: 2,
    state: "open",
    rule: { description: "@unsafe" },
    dependency: { package: { name: "@unsafe" } },
  };
  for (const [name, source] of [
    ["CodeQL", "codeql"],
    ["OPENGREP", "opengrep"],
  ]) {
    const found = normalize("code-scanning", { ...alert, tool: { name } });
    assert.equal(found[0]?.source, source);
    assert.doesNotMatch(JSON.stringify(found), /unsafe/u);
  }
  assert.deepEqual(normalize("code-scanning", { ...alert, tool: { name: "CodeQL-other" } }), []);
  assert.doesNotMatch(JSON.stringify(normalize("dependabot", alert)), /unsafe/u);
  assert.throws(() => normalize("dependabot", { ...alert, number: "2)![evil" }));
  assert.deepEqual(normalize("dependabot", { ...alert, state: "dismissed" }), []);
});
test("private SARIF accepts only Opengrep and explicit results, omitting all result text", () => {
  const run = {
    tool: { driver: { name: "Opengrep" } },
    results: [{ message: { text: "@unsafe" } }],
    properties: { complete: true, fingerprint: "f".repeat(64) },
  };
  const report = (item: unknown) => readSarif({ version: "2.1.0", runs: [item] });
  assert.equal(report(run).count, 1);
  assert.doesNotMatch(JSON.stringify(report(run)), /unsafe/u);
  assert.equal(report({ ...run, results: [] }).count, 0);
  for (const invalid of [
    { ...run, results: null },
    { ...run, tool: { driver: { name: "CodeQL" } } },
    { ...run, properties: {} },
  ])
    assert.throws(() => report(invalid));
});

test("public secret alerts are suppressed before issue creation, updates, conflicts or closure", () => {
  for (const issues of [[], [existing], [existing, existing]]) {
    assert.deepEqual(plan({ ...base, private: false, issues, alerts: secret }), {
      action: "suppressed",
      reason: "public-secret-suppressed",
    });
  }
  assert.equal(
    plan({ ...base, private: false, issues: [existing], alerts: [] }).action,
    "unchanged",
  );
  assert.equal(decide([]).action, "create");
  assert.equal(decide([existing]).action, "update");
});

test("acceptance criteria are plain bullets and remain stable across line endings", () => {
  const first = decide([]);
  assert.equal(first.action, "create");
  assert.match(first.body, /## Acceptance criteria\n\n- Resolve/u);
  assert.doesNotMatch(first.body, /- \[[ x]\]/u);
  assert.equal(
    decide([{ ...existing, body: first.body.replaceAll("\n", "\r\n") }]).action,
    "unchanged",
  );
});

test("hyphen runs are escaped only in the marker and remain matchable on the next run", () => {
  const repo = "company/a---b--c";
  const snapshot = { ...base, repo, alerts: secret };
  const first = plan({ ...snapshot, issues: [] });
  assert.equal(first.action, "create");
  assert.doesNotMatch(first.body.split("\n")[0]?.slice(4, -3) ?? "", /--/u);
  assert.ok(first.body.includes(`https://github.com/${repo}/security/`));
  const issues = [{ ...existing, body: first.body }];
  assert.equal(plan({ ...snapshot, issues }).action, "unchanged");
  assert.equal(plan({ ...snapshot, issues, alerts: [] }).action, "close");
});
