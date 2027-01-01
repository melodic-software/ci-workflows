"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { parseWorkflow } = require("./workflow-yaml.cjs");

const REPO_ROOT = path.join(__dirname, "..", "..");
const NO_HOOKS = ".lefthook/no-hooks.yml";

const readYaml = (file) => parseWorkflow(fs.readFileSync(path.join(REPO_ROOT, file), "utf8"));

test("a repository that lists this one as a Lefthook remote gets its files and none of its hooks", () => {
  assert.deepEqual(readYaml(NO_HOOKS) ?? {}, {});
  const remote = readYaml("lefthook.yml").remotes.find(({ git_url: url }) =>
    url.endsWith("/melodic-software/ci-workflows"),
  );
  assert.deepEqual(remote.configs, [NO_HOOKS], "without a config, Lefthook runs lefthook.yml");
});
