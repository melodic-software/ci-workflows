import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import tempDirs from "../../scripts/temporary-directories.cjs";
import { runPolicyLiterals } from "./run.mjs";

const { makeTemporaryDirectory } = tempDirs;

const LITERAL_BANS = "components/literal-ban-policy/check-literal-bans.mjs";
const MODEL_VERSIONS = "components/literal-ban-policy/model-version.json";
const VARS_REGISTRY = "components/configuration-switches/check-vars-registry.mjs";
const MAGIC_IDS = "components/no-magic-ids/check-no-magic-ids.mjs";

function makeStandards(files) {
  const standards = makeTemporaryDirectory("policy-literals-std-");
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(standards, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return standards;
}

const reporting = (findings) =>
  `process.stdout.write(${JSON.stringify(JSON.stringify({ findings }))});\n`;

const REPORTING_ITS_POLICY = `
const at = process.argv.indexOf("--policy");
const message = at < 0 ? "default policy" : process.argv[at + 1];
process.stdout.write(JSON.stringify({ findings: [{ file: "a.md", line: 1, message }] }));
`;

const UNREGISTERED_VAR = {
  file: ".github/workflows/ci.yml",
  line: 12,
  rule: "unregistered-var",
  message: "vars.UNKNOWN_FLAG is not declared in switches.json",
};

const MAGIC_ID = {
  file: "src/lookup.mjs",
  line: 3,
  rule: "no-magic-id",
  message: "name this ID",
};

const runOn = (standardsRoot, mode) =>
  runPolicyLiterals({
    standardsRoot,
    targetRoot: makeTemporaryDirectory("policy-literals-repo-"),
    mode,
  });

test("runs only the checks that the policy ratchets do not show on a pull request", () => {
  const standards = makeStandards({
    [LITERAL_BANS]: REPORTING_ITS_POLICY,
    [MODEL_VERSIONS]: "{}",
    [VARS_REGISTRY]: reporting([]),
    [MAGIC_IDS]: reporting([MAGIC_ID]),
  });
  const { results } = runOn(standards, "advisory");
  assert.deepEqual(
    results.map(({ check, findings }) => [check, findings.map(({ message }) => message)]),
    [
      ["literal-ban-model-version", [path.join(standards, MODEL_VERSIONS)]],
      ["vars-registry", []],
      ["no-magic-ids", [MAGIC_ID.message]],
    ],
  );
});

test("a finding fails enforcing mode only", () => {
  const standards = makeStandards({
    [LITERAL_BANS]: reporting([]),
    [MODEL_VERSIONS]: "{}",
    [VARS_REGISTRY]: reporting([UNREGISTERED_VAR]),
    [MAGIC_IDS]: reporting([]),
  });
  const advisory = runOn(standards, "advisory");
  assert.equal(advisory.ok, true);
  assert.deepEqual(advisory.results[1].findings, [UNREGISTERED_VAR]);
  assert.equal(runOn(standards, "enforcing").ok, false);
});

test("a checker or policy that standards lacks is a problem, not a pass", () => {
  const { ok, results } = runOn(makeStandards({ [LITERAL_BANS]: reporting([]) }), "enforcing");
  assert.equal(ok, false);
  assert.match(results[0].problem, /model-version\.json is missing .* Fix: .* Not a fix: /u);
  assert.match(results[1].problem, /check-vars-registry\.mjs is missing /u);
  assert.match(results[2].problem, /check-no-magic-ids\.mjs is missing /u);
});

test("advisory mode tolerates missing standards checkout while enforcing fails", () => {
  assert.equal(
    runPolicyLiterals({ standardsRoot: "", targetRoot: ".", mode: "advisory" }).ok,
    true,
  );
  assert.equal(
    runPolicyLiterals({ standardsRoot: "", targetRoot: ".", mode: "enforcing" }).ok,
    false,
  );
});
