import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import tempDirs from "../../scripts/temporary-directories.cjs";
import { runPolicyLiterals } from "./run.mjs";

const { makeTemporaryDirectory } = tempDirs;

function writeStub(dir, rel, findings = []) {
  const target = path.join(dir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ ok: ${findings.length === 0}, findings: ${JSON.stringify(findings)} }));\n`,
    { mode: 0o755 },
  );
}

test("skips vars-registry gracefully when check-vars-registry.mjs is not yet present", () => {
  const standards = makeTemporaryDirectory("policy-literals-std-");
  const repo = makeTemporaryDirectory("policy-literals-repo-");
  writeStub(standards, "components/literal-ban-policy/check-literal-bans.mjs", []);
  writeStub(standards, "components/no-magic-ids/check-no-magic-ids.mjs", []);

  const result = runPolicyLiterals({
    standardsRoot: standards,
    targetRoot: repo,
    mode: "enforcing",
  });
  assert.equal(result.ok, true);
  const varsResult = result.results.find((item) => item.check === "vars-registry");
  assert.match(varsResult?.note ?? "", /skipped/u);
});

test("runs vars-registry automatically when present and fails enforcing mode on findings", () => {
  const standards = makeTemporaryDirectory("policy-literals-std-");
  const repo = makeTemporaryDirectory("policy-literals-repo-");
  writeStub(standards, "components/literal-ban-policy/check-literal-bans.mjs", []);
  writeStub(standards, "components/no-magic-ids/check-no-magic-ids.mjs", []);
  writeStub(standards, "components/configuration-switches/check-vars-registry.mjs", [
    {
      file: ".github/workflows/ci.yml",
      line: 12,
      rule: "unregistered-var",
      message: "vars.UNKNOWN_FLAG is not declared in switches.json",
    },
  ]);

  const advisory = runPolicyLiterals({
    standardsRoot: standards,
    targetRoot: repo,
    mode: "advisory",
  });
  assert.equal(advisory.ok, true);
  assert.equal(advisory.results.find((item) => item.check === "vars-registry")?.findings.length, 1);

  const enforcing = runPolicyLiterals({
    standardsRoot: standards,
    targetRoot: repo,
    mode: "enforcing",
  });
  assert.equal(enforcing.ok, false);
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
