"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const select = require("../actions/select-model-credential/select.cjs");
const { markerName } = require("../actions/check-key-credit/gate.cjs");
const {
  FALLBACK_REASONS,
} = require("../actions/report-lane-outcome/classify.cjs");
const { FALLBACK_SECRET } = require("../actions/run-claude-cli/lane.cjs");
const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

test("the secret names are the ones run-claude-cli derives from the role", () => {
  assert.equal(
    select.secretName("issue-lane", "key"),
    "ISSUE_LANE_CLAUDE_API_KEY",
  );
  assert.equal(
    select.secretName("issue-lane", "subscription"),
    "ISSUE_LANE_CLAUDE_CODE_OAUTH_TOKEN",
  );
  assert.equal(select.secretName("issue-lane", "fallback"), FALLBACK_SECRET);
});

test("the start call names the subscription leg only on a credit skip", () => {
  assert.deepEqual(select.start({ skipKey: true }), {
    "next-leg": "subscription",
    "next-reason": "credit-stop",
  });
  assert.deepEqual(select.start({ skipKey: false }), {
    "next-leg": "key",
    "next-reason": "",
  });
});

test("a leg runs only on its own secret, and the key also not when held off", () => {
  const present = (leg, flags) =>
    select.leg({ leg, role: "reviews", ...flags }).outputs.present;
  for (const leg of ["key", "subscription", "fallback"]) {
    assert.equal(present(leg, { credentialSet: "true" }), "true", leg);
    for (const set of ["false", "", "True", " true", undefined]) {
      assert.equal(
        present(leg, { credentialSet: set }),
        "false",
        `${leg} ${set}`,
      );
    }
  }
  assert.equal(
    present("key", { credentialSet: "true", keyOff: "true" }),
    "false",
  );
  assert.equal(
    present("key", { credentialSet: "true", keyOff: "false" }),
    "true",
  );
  assert.equal(
    present("key", { credentialSet: "true", selected: "subscription" }),
    "false",
  );
  assert.equal(
    present("key", { credentialSet: "true", selected: "key" }),
    "true",
  );
  assert.equal(present("key", { credentialSet: "true", held: true }), "false");
  assert.equal(
    present("subscription", {
      credentialSet: "true",
      keyOff: "true",
      selected: "subscription",
    }),
    "true",
  );
});

test("a leg's fallback reason is the previous leg's next-reason, from the closed list only", () => {
  const reason = (leg, value) =>
    select.leg({ leg, role: "reviews", reason: value }).outputs[
      "fallback-reason"
    ];
  for (const known of FALLBACK_REASONS) {
    assert.equal(reason("subscription", known), known);
    assert.equal(reason("fallback", known), known);
    assert.equal(reason("key", known), "", "the key leg follows no leg");
  }
  for (const forged of ["", "Auth", "auth\n::error::x", "planted"]) {
    assert.equal(reason("subscription", forged), "", JSON.stringify(forged));
  }
});

test("the next leg follows the chain and each leg's handoff reasons", () => {
  const next = (leg, flags, handoff, why) =>
    select.next({
      state: select.leg({
        leg,
        role: "reviews",
        credentialSet: "true",
        ...flags,
      }).outputs.state,
      handoff,
      handoffReason: why,
    });
  const none = { "next-leg": "", "next-reason": "" };
  assert.deepEqual(next("key", {}, "true", "credit-stop"), {
    "next-leg": "subscription",
    "next-reason": "credit-stop",
  });
  assert.deepEqual(next("key", {}, "true", "auth"), {
    "next-leg": "subscription",
    "next-reason": "auth",
  });
  assert.deepEqual(
    next("key", {}, "true", "limit-stop"),
    none,
    "a key leg never limit-stops on",
  );
  assert.deepEqual(next("key", {}, "false", "credit-stop"), none);
  assert.deepEqual(next("key", { credentialSet: "false" }), {
    "next-leg": "subscription",
    "next-reason": "no-key",
  });
  assert.deepEqual(next("key", { keyOff: "true" }), {
    "next-leg": "subscription",
    "next-reason": "no-key",
  });
  assert.deepEqual(next("key", { selected: "subscription" }), {
    "next-leg": "subscription",
    "next-reason": "credit-stop",
  });
  for (const why of ["limit-stop", "credit-stop", "auth"]) {
    assert.deepEqual(
      next("subscription", { fallbackSet: "true" }, "true", why),
      {
        "next-leg": "fallback",
        "next-reason": why,
      },
    );
  }
  assert.deepEqual(
    next("subscription", { credentialSet: "false", fallbackSet: "true" }),
    {
      "next-leg": "fallback",
      "next-reason": "no-key",
    },
  );
  assert.deepEqual(next("subscription", { credentialSet: "false" }), none);
  assert.deepEqual(next("fallback", { credentialSet: "false" }), none);
  assert.deepEqual(next("fallback", {}, "true", "limit-stop"), none);
  for (const state of [
    "",
    "{",
    "null",
    '{"leg":"key"}',
    '{"leg":"x","present":false}',
  ]) {
    assert.deepEqual(
      select.next({ state, handoff: "true", handoffReason: "auth" }),
      none,
      state,
    );
  }
});

const KEY_JOB = "claude-review-key";
const NOW = Date.parse("2026-11-06T12:00:00Z");
const NAME = markerName("REVIEWS_CLAUDE_API_KEY");
const ARTIFACT = (hoursAgo, name = NAME) => ({
  name,
  expired: false,
  created_at: new Date(NOW - hoursAgo * 3600 * 1000).toISOString(),
  workflow_run: { id: 98, repository_id: 1, head_repository_id: 1 },
});

function env(dir, extra = {}) {
  return {
    WORKFLOW_REF:
      "o/r/.github/workflows/pr-review-hosted.yml@refs/pull/1/merge",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_TOKEN: "t",
    GITHUB_API_URL: "https://api.example",
    GITHUB_SERVER_URL: "https://example",
    GITHUB_OUTPUT: path.join(dir, "output"),
    RUNNER_TEMP: dir,
    ...extra,
  };
}

function outputDir(prefix) {
  const dir = makeTemporaryDirectory(prefix);
  fs.writeFileSync(path.join(dir, "output"), "");
  return dir;
}

const inputVariable = (name) =>
  `INPUT_${name.toUpperCase().replaceAll("-", "_")}`;

const outputs = (dir) =>
  Object.fromEntries(
    fs
      .readFileSync(path.join(dir, "output"), "utf8")
      .trim()
      .split("\n")
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );

function counting(artifacts) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (artifacts === null) throw new Error("offline");
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => ({
        artifacts: url.includes("key-credit-stop-") ? artifacts : [],
      }),
    };
  };
  return { urls, fetchImpl };
}

test("the start call reads the credit history once and names the first leg; an empty window is 1 hour", async () => {
  for (const [hoursAgo, leg] of [
    [0.5, "subscription"],
    [3, "key"],
  ]) {
    const dir = outputDir("select-start-");
    const { urls, fetchImpl } = counting([ARTIFACT(hoursAgo)]);
    await select.main(
      env(dir, {
        INPUT_LEG: "start",
        INPUT_ROLE: "reviews",
        INPUT_KEY_JOB: KEY_JOB,
        INPUT_WINDOW_HOURS: "",
        INPUT_PROBE_MINUTES: "0",
      }),
      fetchImpl,
      () => new Date(NOW),
    );
    const out = outputs(dir);
    assert.equal(out["next-leg"], leg, String(hoursAgo));
    assert.equal(out.marker, NAME);
    assert.equal(out["skip-key"], String(leg === "subscription"));
    assert.equal(urls.length, 1);
  }
});

test("the start call names the markers for the role's key, else for the workflow and key job", async () => {
  for (const [role, marker] of [
    ["reviews", NAME],
    ["intake", markerName("INTAKE_CLAUDE_API_KEY")],
    ["", markerName("pr-review-hosted.yml-claude-review-key")],
    ["Not A Role", markerName("pr-review-hosted.yml-claude-review-key")],
  ]) {
    const dir = outputDir("select-start-");
    await select.main(
      env(dir, {
        INPUT_LEG: "start",
        INPUT_ROLE: role,
        INPUT_KEY_JOB: KEY_JOB,
      }),
      counting([]).fetchImpl,
      () => new Date(NOW),
    );
    assert.equal(outputs(dir).marker, marker, role);
  }
});

test("a failed credit read runs the key", async () => {
  const dir = outputDir("select-start-");
  const { fetchImpl } = counting(null);
  const { lines } = await select.main(
    env(dir, { INPUT_LEG: "start", INPUT_KEY_JOB: KEY_JOB }),
    fetchImpl,
    () => new Date(NOW),
  );
  assert.equal(outputs(dir)["next-leg"], "key");
  assert.match(lines.join("\n"), /runs the key/u);
});

test("a key leg with key-job reads the credit history itself; leg and next calls make no API call", async () => {
  const dir = outputDir("select-leg-");
  const inline = counting([
    ARTIFACT(0.5, markerName("PR_VERIFY_CLAUDE_API_KEY")),
  ]);
  await select.main(
    env(dir, {
      INPUT_LEG: "key",
      INPUT_ROLE: "pr-verify",
      INPUT_CREDENTIAL_SET: "true",
      INPUT_KEY_JOB: "check-intent",
    }),
    inline.fetchImpl,
    () => new Date(NOW),
  );
  assert.equal(inline.urls.length, 1);
  assert.equal(outputs(dir).present, "false");
  assert.equal(outputs(dir)["key-skipped"], "true");

  const none = counting([ARTIFACT(0.5)]);
  for (const extra of [
    { INPUT_LEG: "key", INPUT_ROLE: "reviews", INPUT_CREDENTIAL_SET: "true" },
    {
      INPUT_LEG: "subscription",
      INPUT_ROLE: "reviews",
      INPUT_CREDENTIAL_SET: "true",
      INPUT_REASON: "auth",
    },
    {
      INPUT_LEG: "key",
      INPUT_ROLE: "reviews",
      INPUT_SELECTED: "subscription",
      INPUT_KEY_JOB: KEY_JOB,
    },
    {
      INPUT_STATE:
        '{"leg":"key","present":true,"key-skipped":false,"fallback-ready":true}',
      INPUT_HANDOFF: "true",
      INPUT_HANDOFF_REASON: "auth",
    },
  ]) {
    const out = outputDir("select-leg-");
    await select.main(env(out, extra), none.fetchImpl, () => new Date(NOW));
  }
  assert.equal(none.urls.length, 0);
});

test("the leg call writes the outputs the jobs read; the next call reads its state", async () => {
  const dir = outputDir("select-leg-");
  const { lines } = await select.main(
    env(dir, {
      INPUT_LEG: "subscription",
      INPUT_ROLE: "issue-lane",
      INPUT_CREDENTIAL_SET: "false",
      INPUT_FALLBACK_SET: "true",
      INPUT_REASON: "credit-stop",
    }),
  );
  const out = outputs(dir);
  assert.equal(out.present, "false");
  assert.equal(out["fallback-ready"], "true");
  assert.equal(out["fallback-reason"], "credit-stop");
  assert.equal(out["secret-name"], "ISSUE_LANE_CLAUDE_CODE_OAUTH_TOKEN");
  assert.match(
    lines[0],
    /^::warning::ISSUE_LANE_CLAUDE_CODE_OAUTH_TOKEN is empty/u,
  );
  const next = outputDir("select-next-");
  await select.main(env(next, { INPUT_STATE: out.state }));
  assert.deepEqual(outputs(next), {
    "next-leg": "fallback",
    "next-reason": "no-key",
  });
});

test("a role that is not lower-case kebab, or an unknown leg, fails the step", async () => {
  const dir = makeTemporaryDirectory("select-bad-");
  await assert.rejects(
    select.main(env(dir, { INPUT_LEG: "key", INPUT_ROLE: "ISSUE_LANE" })),
    /role/u,
  );
  await assert.rejects(
    select.main(env(dir, { INPUT_LEG: "keys" })),
    /leg "keys"/u,
  );
});

test("the action passes every input to the script and holds the job token back unless it reads", () => {
  const action = parseWorkflow(
    fs.readFileSync(
      path.join(
        __dirname,
        "..",
        "actions",
        "select-model-credential",
        "action.yml",
      ),
      "utf8",
    ),
  );
  const run = action.runs.steps[0];
  for (const name of Object.keys(action.inputs)) {
    if (name === "github-token") continue;
    assert.equal(run.env[inputVariable(name)], `\${{ inputs.${name} }}`, name);
  }
  assert.equal(
    run.env.GITHUB_TOKEN,
    `\${{ inputs.key-job != '' && inputs.github-token || '' }}`,
  );
  assert.equal(action.inputs["window-hours"].default, "");
  assert.equal(action.inputs["probe-minutes"].default, "");
  for (const name of Object.keys(action.outputs)) {
    assert.equal(
      action.outputs[name].value,
      `\${{ steps.select.outputs.${name} }}`,
      name,
    );
  }
});

test("the org switch holds the key off on true, alone or beside REVIEWS_KEY_EXHAUSTED", () => {
  const off = (input, vars) =>
    select.leg({
      leg: "key",
      role: "r",
      credentialSet: "true",
      keyOff: String(evaluate(input, { vars }) ?? ""),
    }).outputs.present === "false";
  const bare = `\${{ vars.CLAUDE_API_KEYS_DISABLED == 'true' }}`;
  const both = `\${{ vars.CLAUDE_API_KEYS_DISABLED == 'true' || vars.REVIEWS_KEY_EXHAUSTED == 'true' }}`;
  for (const input of [bare, both]) {
    assert.equal(off(input, {}), false, input);
    assert.equal(off(input, { CLAUDE_API_KEYS_DISABLED: "false" }), false);
    assert.equal(off(input, { CLAUDE_API_KEYS_DISABLED: "true" }), true);
  }
  assert.equal(off(both, { REVIEWS_KEY_EXHAUSTED: "true" }), true);
  assert.equal(
    off(both, { CLAUDE_API_KEYS_DISABLED: "false", REVIEWS_KEY_EXHAUSTED: "" }),
    false,
  );
});

test("select.cjs exports HANDOFF_REASONS for the plugin-eval credential legs", () => {
  assert.deepEqual(Object.keys(select.HANDOFF_REASONS), [
    "key",
    "subscription",
    "fallback",
  ]);
  for (const reasons of Object.values(select.HANDOFF_REASONS))
    assert.ok(Array.isArray(reasons));
});
