import assert from "node:assert/strict";
import { test } from "node:test";

import { readTextNames } from "#automation-core/text-rules";

import { normalize, readSarif } from "./alerts.ts";
import { type Issue, plan as planWith } from "./issues.ts";
import "#scripts/use-text-rules-fixture.cjs";

const { issue: issueRules } = readTextNames(process.env.STANDARDS_DIR);
const plan = (snapshot: Parameters<typeof planWith>[0]) => planWith(snapshot, issueRules);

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

for (const [source, feed, name] of [
  ["codeql", "code-scanning", "CodeQL"],
  ["dependabot", "dependabot", "Dependabot"],
  ["opengrep", "code-scanning", "Opengrep"],
] as const) {
  const url = `https://github.com/company/project/security/${feed}`;
  const alerts = ["critical", "high", "medium", "low"].flatMap((severity, offset) =>
    normalize(feed, {
      ...payload,
      number: 731 + offset,
      ...(feed === "dependabot"
        ? { security_advisory: { severity } }
        : {
            tool: { name: source },
            rule: { severity: "error", security_severity_level: severity },
          }),
      secret: "unsafe-secret",
      snippet: "unsafe-snippet",
      html_url: "https://unsafe",
    }),
  );
  const snapshot = { ...base, source, alerts, issues: [] };

  test(`public ${source} tracker discloses only the marker and Security tab link`, () => {
    const target = { ...snapshot, private: false };
    const first = plan(target);
    assert.equal(first.action, "create");
    assert.doesNotMatch(first.body, /\(4\)|73[1-4]|critical|high|medium|low|unsafe/iu);
    assert.equal(
      first.body,
      `<!-- security-triage:v1 repo=company/project source=${source} -->\n\n` +
        `## Summary\n\nEvery open ${name} finding has a decision.\n\n` +
        "## Motivation\n\nWithout a decision, a known weakness can stay open unnoticed.\n\n" +
        `## Context\n\nOpen post-merge security alerts require maintainer triage in the repository [Security tab](${url}).`,
    );
    const issues = [{ ...existing, body: first.body }];
    assert.equal(plan({ ...target, issues, alerts: alerts.slice(1) }).action, "noop");
    assert.equal(plan({ ...target, issues, alerts: [] }).action, "close");
    const legacy = [{ ...existing, body: `${first.body}\nAlert 731 critical` }];
    const update = plan({ ...target, issues: legacy });
    assert.equal(update.action, "update");
    assert.equal(update.body, first.body);
  });

  test(`private ${source} tracker keeps canonical alert links and severities without raw data`, () => {
    const first = plan(snapshot);
    assert.equal(first.action, "create");
    assert.ok(
      first.body.includes(
        `-->\n\n## Summary\n\nEvery open ${name} finding has a decision.\n\n## Motivation\n`,
      ),
    );
    assert.ok(first.body.includes(`](${url}) (4)`));
    assert.ok(first.body.includes(`[Alert 731](${url}/731) critical`));
    assert.ok(first.body.includes(`[Alert 732](${url}/732) high`));
    assert.doesNotMatch(first.body, /unsafe/u);
  });
}

test("code scanning prefers security severity and falls back only when it is null or absent", () => {
  const alert = { number: 1, state: "open", tool: { name: "CodeQL" } };
  for (const [rule, expected] of [
    [{ severity: "error", security_severity_level: "critical" }, "critical"],
    [{ severity: "warning", security_severity_level: null }, "warning"],
    [{ severity: "note" }, "note"],
    [{ severity: "error", security_severity_level: "@unsafe" }, ""],
    [{ severity: "@unsafe" }, ""],
  ] as const) {
    const [found] = normalize("code-scanning", { ...alert, rule });
    assert.equal(found?.details, expected);
  }
});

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
    "noop",
  );
  assert.equal(decide([{ ...existing, body: update.body }]).action, "update");
  assert.equal(decide([existing], []).action, "close");
  assert.equal(decide([], []).action, "noop");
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

test("public secret checks skip before issue creation, updates, conflicts or closure", () => {
  for (const issues of [[], [existing], [existing, existing]]) {
    for (const alerts of [secret, []])
      assert.deepEqual(plan({ ...base, private: false, issues, alerts }), { action: "skip" });
  }
  assert.equal(decide([]).action, "create");
  assert.equal(decide([existing]).action, "update");
});

test("acceptance criteria are plain bullets and remain stable across line endings", () => {
  const first = decide([]);
  assert.equal(first.action, "create");
  assert.match(first.body, /## Acceptance criteria\n\n- Resolve/u);
  assert.doesNotMatch(first.body, /- \[[ x]\]/u);
  assert.equal(decide([{ ...existing, body: first.body.replaceAll("\n", "\r\n") }]).action, "noop");
});

test("hyphen runs are escaped only in the marker and remain matchable on the next run", () => {
  const repo = "company/a---b--c";
  const snapshot = { ...base, repo, alerts: secret };
  const first = plan({ ...snapshot, issues: [] });
  assert.equal(first.action, "create");
  assert.doesNotMatch(first.body.split("\n")[0]?.slice(4, -3) ?? "", /--/u);
  assert.ok(first.body.includes(`https://github.com/${repo}/security/`));
  const issues = [{ ...existing, body: first.body }];
  assert.equal(plan({ ...snapshot, issues }).action, "noop");
  assert.equal(plan({ ...snapshot, issues, alerts: [] }).action, "close");
});
