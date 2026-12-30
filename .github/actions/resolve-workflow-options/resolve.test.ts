import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";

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

test("check-tools aliases to tools-to-install unless tools-to-install is explicitly set", () => {
  const fromCtx = resolveWorkflowOptions({
    optionsJson: JSON.stringify({ ctx: { "check-tools": '["biome","ruff"]' } }),
  });
  assert.equal(fromCtx["tools-to-install"], '["biome","ruff"]');
  assert.equal(fromCtx["check-tools"], '["biome","ruff"]');

  const explicitWins = resolveWorkflowOptions({
    optionsJson: JSON.stringify({
      ctx: { "check-tools": '["biome"]' },
      "tools-to-install": '["shfmt"]',
    }),
  });
  assert.equal(explicitWins["tools-to-install"], '["shfmt"]');

  const explicitEmptyArrayWins = resolveWorkflowOptions({
    optionsJson: JSON.stringify({ ctx: { "check-tools": '["biome"]' }, "tools-to-install": "[]" }),
  });
  assert.equal(explicitEmptyArrayWins["tools-to-install"], "[]");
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

test("spec-verify receives repo-declared checks.tools via spec-check-tools without leaking check-tools to other review jobs", () => {
  const resolveContext = readWorkflow("_resolve-pr-context.yml");
  assert.match(
    resolveContext,
    /spec-check-tools:\s*\$\{\{\s*steps\.stage-configs\.outputs\.spec-check-tools\s*\|\|\s*'?\[\]'?\s*\}\}/u,
    "_resolve-pr-context.yml must export spec-check-tools from stage-configs",
  );
  assert.doesNotMatch(
    resolveContext,
    /^\s+check-tools:/mu,
    "_resolve-pr-context.yml must not export check-tools into shared ctx outputs",
  );

  const reviewWorkflow = readWorkflow("review-pull-request.yml");
  const verifySpecBlock =
    reviewWorkflow.match(/^\s{2}verify-spec:\r?\n[\s\S]*?(?=^\s{2}[a-z0-9-]+:)/mu)?.[0] ?? "";
  assert.match(
    verifySpecBlock,
    /"tools-to-install":\{\d+\}[\s\S]*needs\.resolve-pr-context\.outputs\.spec-check-tools/u,
    "verify-spec job in review-pull-request.yml must forward spec-check-tools as tools-to-install",
  );

  for (const jobName of ["review-code", "review-security", "assess-merge-risk"]) {
    const jobBlock =
      reviewWorkflow.match(
        new RegExp(`^\\s{2}${jobName}:\\r?\\n[\\s\\S]*?(?=^\\s{2}[a-z0-9-]+:)`, "mu"),
      )?.[0] ?? "";
    assert.ok(jobBlock.length > 0, `expected ${jobName} job in review-pull-request.yml`);
    assert.doesNotMatch(
      jobBlock,
      /tools-to-install|spec-check-tools/u,
      `${jobName} must not install spec-verify check tools`,
    );
  }

  const sharedCtx = { "spec-check-tools": '["shfmt","biome"]' };
  const otherReviewStage = resolveWorkflowOptions({
    optionsJson: JSON.stringify({ ctx: sharedCtx }),
  });
  assert.equal(otherReviewStage["tools-to-install"], undefined);

  const verifySpecWithTools = resolveWorkflowOptions({
    optionsJson: JSON.stringify({
      ctx: sharedCtx,
      "tools-to-install": sharedCtx["spec-check-tools"],
    }),
  });
  assert.equal(verifySpecWithTools["tools-to-install"], '["shfmt","biome"]');

  const verifySpecWithoutTools = resolveWorkflowOptions({
    optionsJson: JSON.stringify({ ctx: { "spec-check-tools": "[]" }, "tools-to-install": "[]" }),
  });
  assert.equal(verifySpecWithoutTools["tools-to-install"], "[]");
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

const ALL_14_AGENT_WORKFLOWS = [
  "admit-work-items.yml",
  "explore.yml",
  "implement-work-item.yml",
  "merge-pull-request.yml",
  "research.yml",
  "review-pull-request.yml",
  "run-mutation-tests.yml",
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
  "run-mutation-tests.yml",
  "_execute-agent.yml",
  "implement-work-item.yml",
  "simplify-code.yml",
  "tidy-code.yml",
];

const NEW_CHILD_WORKFLOWS = ["_resolve-pr-context.yml", "_build-mutation-partitions.yml"];

const OIDC_PUBLISH_ACTIONS = [
  "publish-pr-verdict",
  "publish-work-item",
  "publish-unblock-result",
  "publish-investigation",
  "publish-mutation-report",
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

test("all 14 agent workflows declare options-json and unpack via resolve-workflow-options", () => {
  for (const name of ALL_14_AGENT_WORKFLOWS) {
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

test("all 7 decomposed monoliths and child workflows stay <= 500 lines and child workflows stay <= 7 inputs", () => {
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
