"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const { makeTemporaryDirectory } = require("./temporary-directories.cjs");

/** The switch step's outputs for a review whose three stages use one provider. */
function switchMatrixOutputs(provider, env) {
  const file = path.join(makeTemporaryDirectory("switch-matrix-"), "output");
  execFileSync(
    "bash",
    [path.join(__dirname, "automation-pr-switch-matrix.sh")],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: file,
        ORG_ON: "true",
        REPO_ON: "true",
        CODE_PROV: provider,
        SEC_PROV: provider,
        SPEC_PROV: provider,
        ...env,
      },
    },
  );
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(/=(.*)/su).slice(0, 2)),
  );
}

module.exports = { switchMatrixOutputs };
