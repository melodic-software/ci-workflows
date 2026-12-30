"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_PROBLEMS_PER_RUN = 5;
const FINGERPRINT = /^[0-9a-f]{16}$/u;

function run({ core, env = process.env }) {
  const problems = new Map();
  for (const file of fs.readdirSync(env.REPORTS_DIR).sort()) {
    const reports = JSON.parse(fs.readFileSync(path.join(env.REPORTS_DIR, file), "utf8"));
    for (const problem of reports) {
      const { fingerprint } = problem;
      if (FINGERPRINT.test(fingerprint) && !problems.has(fingerprint)) {
        problems.set(fingerprint, problem);
      }
    }
  }
  const listed = [...problems.values()].slice(0, MAX_PROBLEMS_PER_RUN);
  core.setOutput("problems", listed.length === 0 ? "" : JSON.stringify(listed));
}

module.exports = { run };
