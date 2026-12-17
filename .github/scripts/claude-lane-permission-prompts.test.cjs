"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { cliArgs, readConfig } = require("../actions/run-claude-cli/lane.cjs");
const { evaluate } = require("./actions-expression.cjs");
const { makeTemporaryDirectory } = require("./temporary-directories.cjs");
const { parseWorkflow } = require("./workflow-yaml.cjs");

const root = path.join(__dirname, "..");
const workflowsDirectory = path.join(root, "workflows");
const action = parseWorkflow(
  fs.readFileSync(
    path.join(root, "actions", "run-claude-cli", "action.yml"),
    "utf8",
  ),
);
const runStep = action.runs.steps.find((s) => s.id === "run");
const USES =
  /^(?:\$|\.|[\w.-]+\/[\w.-]+)\/\.github\/actions\/run-claude-cli(?:@\S+)?$/u;

function calls() {
  const found = [];
  for (const file of fs.readdirSync(workflowsDirectory).sort()) {
    if (!/\.ya?ml$/u.test(file)) continue;
    const text = fs.readFileSync(path.join(workflowsDirectory, file), "utf8");
    const steps = Object.entries(parseWorkflow(text).jobs ?? {}).flatMap(
      ([job, body]) =>
        (body.steps ?? [])
          .filter((s) => USES.test(String(s.uses ?? "")))
          .map((s) => ({ file, job, step: s })),
    );
    const lines = text.match(/^\s*(?:-\s+)?uses:\s*\S*run-claude-cli\b/gmu);
    assert.equal(steps.length, lines?.length ?? 0, file);
    found.push(...steps);
  }
  return found;
}

test("run-claude-cli always passes --permission-prompts none across workflows and action defaults", () => {
  const found = calls();

  const workspace = makeTemporaryDirectory("permission-prompts-");
  fs.mkdirSync(path.join(workspace, ".lane", "plugins", "review"), {
    recursive: true,
  });
  const prompt = path.join(workspace, "prompt.md");
  const schema = path.join(workspace, "schema.json");
  fs.writeFileSync(prompt, "Run.\n");
  fs.writeFileSync(schema, "{}");
  const contexts = {
    inputs: {
      lane: "code",
      role: "reviews",
      "credential-kind": "api-key",
      "prompt-file": prompt,
      "json-schema-file": schema,
      model: "sonnet",
      effort: "high",
      "max-turns": "75",
      "permission-mode": "dontAsk",
      "allowed-tools": "",
      "disallowed-tools": "",
      tools: "",
      sandbox: "true",
      "fallback-ready": "false",
      "otel-receiver": "true",
      "cli-version": "2.1.302",
      "leg-timeout-minutes": "30",
    },
    secrets: new Proxy({}, { get: (_, name) => `${String(name)}-for-tests` }),
    steps: {
      compose: {
        outputs: {
          "prompt-file": prompt,
          "schema-file": schema,
          skill: "review:code-review",
          model: "sonnet",
          effort: "high",
          "max-turns": "75",
          "cli-version": "2.1.302",
        },
      },
      credential: { outputs: { "fallback-ready": "false" } },
      "prepare-leg": {
        outputs: {
          "resolved-prompt-file": prompt,
          "resolved-schema-file": schema,
        },
      },
      "resolve-prompt": {
        outputs: {
          "resolved-prompt-file": prompt,
          "resolved-schema-file": schema,
        },
      },
    },
  };
  const resolve = (value, scope) =>
    String(value ?? "").replace(/\$\{\{([\s\S]*?)\}\}/gu, (_, expression) =>
      String(evaluate(expression, scope) ?? ""),
    );

  const runCases = [
    ...found.map(({ file, job, step }) => ({
      label: `${file} / ${job} / ${step.name}`,
      withMap: step.with ?? {},
    })),
    {
      label: "run-claude-cli/action.yml defaults",
      withMap: {
        "api-key": "test-api-key",
        "options-json": JSON.stringify({
          lane: "code",
          role: "reviews",
          "prompt-file": prompt,
          "json-schema-file": schema,
          model: "sonnet",
          effort: "high",
          "max-turns": "75",
          "permission-mode": "dontAsk",
        }),
      },
    },
  ];

  for (const { label, withMap } of runCases) {
    const supplied = Object.fromEntries(
      Object.entries(withMap).map(([k, v]) => [k, resolve(v, contexts)]),
    );
    for (const input of Object.keys(supplied)) {
      assert.ok(input in action.inputs, `${label}: unknown input ${input}`);
    }
    const inputs = Object.fromEntries(
      Object.entries(action.inputs).map(([name, spec]) => [
        name,
        supplied[name] ?? String(spec.default ?? ""),
      ]),
    );
    const env = { GITHUB_WORKSPACE: workspace };
    for (const [name, value] of Object.entries(runStep.env)) {
      env[name] = resolve(value, {
        inputs,
        steps: {
          install: {
            outputs: {
              "cli-version": "2.1.302",
              "cli-path": "/usr/bin/claude",
            },
          },
          workdir: { outputs: { path: workspace } },
        },
      });
    }
    const args = cliArgs(readConfig(env));
    const at = args.indexOf("--permission-prompts");
    assert.ok(at !== -1, `${label}: no --permission-prompts`);
    assert.equal(args[at + 1], "none", label);
  }
});
