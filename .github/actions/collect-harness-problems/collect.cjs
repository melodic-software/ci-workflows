"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_PROBLEMS_PER_RUN = 5;
const FINGERPRINT = /^[0-9a-f]{16}$/u;

function run({ core, env = process.env }) {
  const files = fs.existsSync(env.REPORTS_DIR) ? fs.readdirSync(env.REPORTS_DIR) : [];
  const takenInTurnFromEachFile = files
    .sort()
    .map((file) => JSON.parse(fs.readFileSync(path.join(env.REPORTS_DIR, file), "utf8")))
    .flatMap((reports) => reports.map((problem, position) => ({ problem, position })))
    .sort((a, b) => a.position - b.position);
  const problems = new Map();
  for (const { problem } of takenInTurnFromEachFile) {
    const { fingerprint } = problem;
    if (FINGERPRINT.test(fingerprint) && !problems.has(fingerprint)) {
      problems.set(fingerprint, problem);
    }
  }
  const listed = [...problems.values()].slice(0, MAX_PROBLEMS_PER_RUN);
  if (listed.length < problems.size) {
    core.info(
      `This run counts ${listed.length} of ${problems.size} harness problems, the most for one run.`,
    );
  }
  core.setOutput("problems", listed.length === 0 ? "" : JSON.stringify(listed));
}

module.exports = { run };
