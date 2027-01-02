import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

import { TOOL_PROFILE_PERMISSIONS } from "#automation-core/agent-execution";

import temporaryDirectories from "../../scripts/temporary-directories.cjs";
import { formatGithubOutputs, main, resolveWorkflowOptions } from "./resolve.ts";

const { parseWorkflow } = createRequire(import.meta.url)("../../scripts/workflow-yaml.cjs");
const { makeTemporaryDirectory } = temporaryDirectories;

test("explicit non-default legacy inputs take precedence over options-json and defaults", () => {
  const resolved = resolveWorkflowOptions({
    inputsJson: JSON.stringify({
      "config-path": "custom/automation.json",
      role: "automations",
      "issue-number": "42",
      "block-outside-reads": false,
      "options-json": JSON.stringify({
        "config-path": "from-options.json",
        role: "reviews",
        "issue-number": "99",
        "block-outside-reads": true,
        model: "claude-opus-4-6",
      }),
    }),
    defaultsJson: JSON.stringify({
      "config-path": "automation.json",
      role: "automations",
      "block-outside-reads": false,
    }),
  });

  assert.equal(resolved["config-path"], "custom/automation.json");
  assert.equal(resolved.role, "reviews");
  assert.equal(resolved["issue-number"], "42");
  assert.equal(resolved["block-outside-reads"], "true");
  assert.equal(resolved.model, "claude-opus-4-6");
});

test("boolean legacy input differing from default overrides options-json", () => {
  const resolved = resolveWorkflowOptions({
    inputsJson: JSON.stringify({
      "trusted-prompts-only": false,
      "options-json": JSON.stringify({ "trusted-prompts-only": true }),
    }),
    defaultsJson: JSON.stringify({ "trusted-prompts-only": true }),
  });

  assert.equal(resolved["trusted-prompts-only"], "false");
});

test("options-json boolean false overrides default true when legacy input matches default", () => {
  const resolved = resolveWorkflowOptions({
    inputsJson: JSON.stringify({
      "trusted-prompts-only": true,
      "merge-enabled": "true",
      "options-json": JSON.stringify({ "trusted-prompts-only": false, "merge-enabled": "false" }),
    }),
    defaultsJson: JSON.stringify({ "trusted-prompts-only": true, "merge-enabled": "true" }),
  });

  assert.equal(resolved["trusted-prompts-only"], "false");
  assert.equal(resolved["merge-enabled"], "false");
});

test("nested ctx object in options-json flattens with top-level keys taking precedence", () => {
  const resolved = resolveWorkflowOptions({
    optionsJson: JSON.stringify({
      ctx: { "head-sha": "a".repeat(40), "base-ref": "main", stage: "all" },
      stage: "code-review",
      "ctx-result": "success",
    }),
  });

  assert.equal(resolved["head-sha"], "a".repeat(40));
  assert.equal(resolved["base-ref"], "main");
  assert.equal(resolved.stage, "code-review");
  assert.equal(resolved["ctx-result"], "success");
});

test("multi-level nested ctx and defaults objects flatten with outer > ctx > inner ctx > defaults precedence", () => {
  const resolved = resolveWorkflowOptions({
    optionsJson: JSON.stringify({
      defaults: {
        "allowed-tools": "Read\nGrep\nGlob",
        "max-turns": "25",
        "trusted-prompts-only": true,
      },
      ctx: {
        ctx: {
          "head-sha": "b".repeat(40),
          "entity-kind": "pr",
          "entity-id": "42",
          "max-turns": "10",
          "allowed-tools": "",
        },
        "max-turns": "15",
        "trusted-prompts-only": false,
      },
      "credential-kind": "subscription",
    }),
  });

  assert.equal(resolved["allowed-tools"], "Read\nGrep\nGlob");
  assert.equal(resolved["head-sha"], "b".repeat(40));
  assert.equal(resolved["entity-kind"], "pr");
  assert.equal(resolved["entity-id"], "42");
  assert.equal(resolved["max-turns"], "15");
  assert.equal(resolved["trusted-prompts-only"], "false");
  assert.equal(resolved["credential-kind"], "subscription");
});

test("has-shell names the options that give the agent a shell, and the profile wins over the tools", () => {
  const hasShell = (options: Record<string, string>) =>
    resolveWorkflowOptions({ optionsJson: JSON.stringify({ ctx: options }) })["has-shell"];
  assert.equal(hasShell({ tools: "Read\nBash", "allowed-tools": "Read" }), "true");
  assert.equal(hasShell({ "allowed-tools": "Read\nBash(git log:*)" }), "true");
  assert.equal(hasShell({ tools: "read\nshell" }), "true");
  assert.equal(hasShell({ tools: "Read\nBash", "disallowed-tools": "Bash" }), undefined);
  assert.equal(hasShell({ tools: "Read\nBash", "disallowed-tools": "Bash(rm:*)" }), "true");
  for (const [profile, { allow }] of Object.entries(TOOL_PROFILE_PERMISSIONS)) {
    const expected = allow.includes("shell") ? "true" : undefined;
    assert.equal(hasShell({ "tool-profile": profile }), expected, profile);
  }
  assert.equal(hasShell({ "tool-profile": "readonly-inspect", tools: "Bash" }), undefined);
  assert.equal(hasShell({ tools: "Read\nGrep", "allowed-tools": "Read" }), undefined);
});

test("soft-fail resolves from options-json with false default and is declared in action.yml", () => {
  const defaultsJson = JSON.stringify({ "soft-fail": "false" });
  assert.equal(resolveWorkflowOptions({ defaultsJson })["soft-fail"], "false");
  assert.equal(
    resolveWorkflowOptions({ defaultsJson, optionsJson: JSON.stringify({ "soft-fail": "true" }) })[
      "soft-fail"
    ],
    "true",
  );
  assert.equal(
    resolveWorkflowOptions({ defaultsJson, optionsJson: JSON.stringify({ "soft-fail": true }) })[
      "soft-fail"
    ],
    "true",
  );
  assert.equal(
    resolveWorkflowOptions({ defaultsJson, optionsJson: JSON.stringify({ "soft-fail": "false" }) })[
      "soft-fail"
    ],
    "false",
  );

  const actionText = fs.readFileSync(
    path.join(REPO_ROOT, ".github/actions/resolve-workflow-options/action.yml"),
    "utf8",
  );
  assert.match(
    actionText,
    /^ {2}soft-fail:\r?\n {4}description: Resolved `soft-fail` option\.\r?\n {4}value: \$\{\{ steps\.resolve\.outputs\.soft-fail \}\}$/mu,
    "resolve-workflow-options/action.yml must declare output 'soft-fail'",
  );
});

test("malformed or non-object options-json fails closed", () => {
  assert.throws(
    () => resolveWorkflowOptions({ optionsJson: "{bad json" }),
    /options-json is not valid JSON/u,
  );
  assert.throws(
    () => resolveWorkflowOptions({ optionsJson: "[1,2,3]" }),
    /options-json must be a JSON object/u,
  );
});

test("strict-keys rejects unknown options-json keys", () => {
  assert.throws(
    () =>
      resolveWorkflowOptions({
        optionsJson: JSON.stringify({ model: "sonnet", bogus: "1" }),
        strictKeysJson: JSON.stringify(["model"]),
      }),
    /unsupported key\(s\): bogus/u,
  );
});

for (const group of ["ctx", "defaults"]) {
  test(`strict-keys refuses a supported key inside ${group}`, () => {
    assert.throws(
      () =>
        resolveWorkflowOptions({
          optionsJson: JSON.stringify({ [group]: { "closes-issue": "7" } }),
          strictKeysJson: JSON.stringify(["closes-issue"]),
        }),
      new RegExp(`unsupported key\\(s\\): ${group}\\.`, "u"),
    );
  });
}

test("strict-keys names a key in the wrong spelling and lists the supported keys", () => {
  assert.throws(
    () =>
      resolveWorkflowOptions({
        optionsJson: JSON.stringify({ closes_issue: "7" }),
        strictKeysJson: JSON.stringify(["model", "closes-issue"]),
      }),
    /unsupported key\(s\): closes_issue\. Supported keys: closes-issue, model/u,
  );
});

test("multiline option values serialize with safe heredoc delimiters in GITHUB_OUTPUT", () => {
  const dir = makeTemporaryDirectory("rwo-test-");
  const outFile = path.join(dir, "output");
  fs.writeFileSync(outFile, "");
  const code = main({
    GITHUB_OUTPUT: outFile,
    RWO_OPTIONS_JSON: JSON.stringify({ tools: "Read\nGrep\nGlob", model: "claude-sonnet-4-6" }),
  });
  assert.equal(code, 0);
  const written = fs.readFileSync(outFile, "utf8");
  assert.match(written, /^model=claude-sonnet-4-6$/mu);
  assert.match(written, /^tools<<__RWO_[0-9a-f]+__\nRead\nGrep\nGlob\n__RWO_[0-9a-f]+__$/mu);
  const formatted = formatGithubOutputs({ a: "1" });
  assert.match(formatted, /^resolved-json=\{"a":"1"\}$/mu);
});

test("rejects concurrency-key inputs supplied inside options-json when listed in top-level-only-keys", () => {
  assert.throws(
    () =>
      resolveWorkflowOptions({
        inputsJson: JSON.stringify({ "issue-number": "", "work-item-id": "" }),
        optionsJson: JSON.stringify({ "issue-number": "42", model: "opus" }),
        topLevelOnlyKeysJson: JSON.stringify(["issue-number", "work-item-id"]),
      }),
    /must be passed as top-level workflow inputs.*issue-number/u,
  );
  const ok = resolveWorkflowOptions({
    inputsJson: JSON.stringify({ "issue-number": "42", "work-item-id": "" }),
    optionsJson: JSON.stringify({ model: "opus" }),
    topLevelOnlyKeysJson: JSON.stringify(["issue-number", "work-item-id"]),
  });
  assert.equal(ok["issue-number"], "42");
  assert.equal(ok.model, "opus");
});

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

const readWorkflow = (name: string) =>
  fs.readFileSync(path.join(REPO_ROOT, ".github/workflows", name), "utf8");

const AGENT_WORKFLOWS = [
  "explore.yml",
  "implement-work-item.yml",
  "merge-pull-request.yml",
  "research.yml",
  "review-pull-request.yml",
  "scan-architecture.yml",
  "simplify-code.yml",
  "tidy-code.yml",
  "triage-work-item.yml",
  "unblock-pull-request.yml",
  "_execute-agent.yml",
  "_partitioned-agent-stage.yml",
];

const DECOMPOSED_MONOLITHS = [
  "review-pull-request.yml",
  "unblock-pull-request.yml",
  "_execute-agent.yml",
  "implement-work-item.yml",
  "simplify-code.yml",
  "tidy-code.yml",
];

const NEW_CHILD_WORKFLOWS = ["_resolve-pr-context.yml"];

const OIDC_PUBLISH_ACTIONS = [
  "publish-pr-verdict",
  "publish-work-item",
  "publish-unblock-result",
  "publish-investigation",
];

function inputNames(yamlText: string): string[] {
  const document = parseWorkflow(yamlText);
  return Object.keys((document.on?.workflow_call ?? document).inputs ?? {});
}

const USES_RESOLVER = /uses:\s*\$\/\.github\/actions\/resolve-workflow-options/u;

const RESOLVING_CHILDREN = new Map([
  ["review-pull-request.yml", "_resolve-pr-context.yml"],
  ["_partitioned-agent-stage.yml", "_execute-agent.yml"],
]);

test("every agent workflow declares options-json and unpacks via resolve-workflow-options", () => {
  for (const name of AGENT_WORKFLOWS) {
    const text = readWorkflow(name);
    const inputs = inputNames(text);
    assert.ok(
      inputs.includes("options-json"),
      `${name} must declare options-json in workflow_call.inputs`,
    );
    const child = RESOLVING_CHILDREN.get(name);
    const delegatesToChild =
      child !== undefined &&
      text.includes(`uses: $/.github/workflows/${child}`) &&
      USES_RESOLVER.test(readWorkflow(child));
    assert.ok(
      delegatesToChild || USES_RESOLVER.test(text),
      `${name} must invoke $/.github/actions/resolve-workflow-options (directly or via _resolve-pr-context.yml / _execute-agent.yml)`,
    );
  }
});

test("the decomposed monoliths and child workflows stay <= 500 lines and child workflows stay <= 7 inputs", () => {
  for (const name of [...DECOMPOSED_MONOLITHS, ...NEW_CHILD_WORKFLOWS]) {
    const text = readWorkflow(name);
    const lineCount = text.split(/\r?\n/u).length;
    assert.ok(lineCount <= 500, `${name} has ${lineCount} lines (must be <= 500)`);
  }
  for (const name of NEW_CHILD_WORKFLOWS) {
    const text = readWorkflow(name);
    const inputs = inputNames(text);
    assert.ok(inputs.length <= 7, `${name} declares ${inputs.length} inputs (must be <= 7)`);
  }
});

test("triage runs with an options-json key that it does not know, without a message, and keeps the other options", () => {
  const step = Object.values(
    parseWorkflow(readWorkflow("triage-work-item.yml")).jobs as Record<
      string,
      { steps?: { id?: string; with?: Record<string, string> }[] }
    >,
  )
    .flatMap(({ steps }) => steps ?? [])
    .find(({ id }) => id === "opts");
  assert.ok(step?.with);
  const settings = step.with;
  const resolve = (options: Record<string, unknown>) => {
    const outFile = path.join(makeTemporaryDirectory("rwo-unknown-key-"), "output");
    const optionsJson = JSON.stringify(options);
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, "resolve.ts")],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_OUTPUT: outFile,
          RWO_INPUTS_JSON: JSON.stringify({
            "issue-number": "42",
            "work-item-id": "",
            role: "issue-lane",
            "options-json": optionsJson,
          }),
          RWO_OPTIONS_JSON: optionsJson,
          RWO_DEFAULTS_JSON: settings["defaults-json"],
          RWO_STRICT_KEYS: settings["strict-keys"] ?? "",
          RWO_TOP_LEVEL_ONLY_KEYS: settings["top-level-only-keys"] ?? "",
        },
      },
    );
    assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: "", stderr: "" });
    const line = /^resolved-json=(.*)$/mu.exec(fs.readFileSync(outFile, "utf8"));
    return JSON.parse(line?.[1] ?? "") as Record<string, string>;
  };
  const known = {
    role: "issue-lane",
    "config-path": "custom.json",
    "broker-url": "https://broker.example",
  };
  const { "unknown-option": unknown, ...others } = resolve({ ...known, "unknown-option": true });
  assert.equal(unknown, "true");
  assert.deepEqual(others, resolve(known));
  assert.equal(others["config-path"], "custom.json");
});

test("internal publish/context composite actions declare <= 7 inputs and accept options-json", () => {
  for (const actionName of [
    "collect-unblock-context",
    "publish-work-result",
    ...OIDC_PUBLISH_ACTIONS,
  ]) {
    const file = path.join(REPO_ROOT, ".github/actions", actionName, "action.yml");
    const text = fs.readFileSync(file, "utf8");
    const inputs = inputNames(text);
    assert.ok(inputs.length <= 7, `${actionName} declares ${inputs.length} inputs (must be <= 7)`);
    assert.ok(inputs.includes("options-json"), `${actionName} must declare options-json`);
    if (OIDC_PUBLISH_ACTIONS.includes(actionName)) {
      assert.match(
        text,
        USES_RESOLVER,
        `${actionName} must unpack options-json via resolve-workflow-options`,
      );
    }
  }
});

test("publish-work-result unpacks OPTIONS_JSON for reduced action surface", async () => {
  const { publishWork } = await import("../publish-work-result/publish.mjs");
  const dir = makeTemporaryDirectory("pwr-opts-");
  const summaryFile = path.join(dir, "summary.json");
  const outputs: Record<string, string> = {};
  const result = await publishWork({
    github: {},
    issueGithub: {},
    context: { repo: { owner: "acme", repo: "demo" } },
    core: {
      setOutput: (k: string, v: string) => {
        outputs[k] = String(v);
      },
    },
    env: {
      SELECTED_ISSUE: "",
      OPTIONS_JSON: JSON.stringify({
        "slot-id": "slot-2",
        "should-run": "false",
        "summary-payload": summaryFile,
      }),
    },
  });
  assert.equal(result.status, "skipped");
  assert.equal(outputs["work-status"], "skipped");
  const summary = JSON.parse(fs.readFileSync(summaryFile, "utf8"));
  assert.equal(summary.stageId, "work-implementation (slot-2)");
});
