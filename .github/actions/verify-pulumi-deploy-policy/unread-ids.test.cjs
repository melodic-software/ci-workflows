"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

function diagnostics(resources) {
  return execFileSync("jq", ["-r", "-f", path.join(__dirname, "unread-ids.jq")], {
    input: JSON.stringify({ deployment: { resources } }),
    encoding: "utf8",
  });
}

test("ids that only contain a zero pass, and so do resources without an id", () => {
  const ids = ["demo:0:10", "demo:prod:01", "demo:10", "10", "demo-0", "demo/0"];
  assert.equal(diagnostics([...ids.map((id) => ({ id })), { outputs: { id: "0" } }]), "");
});

test("zero IDs produce one escaped error per resource, including child resources", () => {
  const errors = diagnostics([
    {
      urn: "urn:pulumi:prod::demo::parent:index:Parent$github:index/repositoryRuleset:RepositoryRuleset::rules::main",
      id: 0,
    },
    {
      type: "github:index/repositoryDeployKey:RepositoryDeployKey",
      urn: "urn:pulumi:prod::demo::github:index/repositoryDeployKey:RepositoryDeployKey::key%\nname",
      id: "demo:0",
    },
  ])
    .trimEnd()
    .split("\n");
  assert.equal(errors.length, 2);
  assert.match(
    errors[0],
    /^::error::.*rules::main \(id 0\).*Repair the state entry, then preview again/u,
  );
  assert.match(errors[1], /^::error::.*key%25%0Aname \(id demo:0\)/u);
});
