"use strict";

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");

const CONTRACT_CHECK_RE = /(?:^| \/ )PR Check Contract$/u;
const GATE_DIRECTORY = path.resolve(__dirname, "../pr-require-checks");
const SCRIPT_TIMEOUT_MS = 120_000;
const runFile = promisify(execFile);

const isContractCheck = ({ name }) => CONTRACT_CHECK_RE.test(String(name));

function readStepOutput(file, name) {
  const line = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .findLast((entry) => entry.startsWith(`${name}=`));
  return line === undefined ? "" : line.slice(name.length + 1);
}

async function readChangesOwnerPaths({ repo, baseRef, prNumber, core, env }) {
  if (!env.GH_TOKEN) return "unknown";
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "owner-paths-"));
  const output = path.join(scratch, "output");
  const gateEnv = {
    ...process.env,
    GH_TOKEN: env.GH_TOKEN,
    GITHUB_OUTPUT: output,
    REPOSITORY: `${repo.owner}/${repo.repo}`,
    BASE_REF: baseRef,
    OPTIONS_JSON: "{}",
    EVENT_NAME: "pull_request",
    PR_NUMBER: String(prNumber),
  };
  const run = (script, extraEnv) =>
    runFile("bash", [path.join(GATE_DIRECTORY, script)], {
      env: { ...gateEnv, ...extraEnv },
      timeout: SCRIPT_TIMEOUT_MS,
    });
  try {
    fs.writeFileSync(output, "");
    await run("check-pr-contract/resolve-options.sh");
    const ownPaths = readStepOutput(output, "owner-approval-paths");
    const held = await run("check-owner-approval/run.sh", {
      OWNER_APPROVAL_PATHS: ownPaths,
    }).catch((error) => error);
    const answer = readStepOutput(output, "changes-owner-paths");
    if (answer !== "") return answer;
    throw new Error(held.stdout || held.message);
  } catch (error) {
    const cause = String(error.stdout || error.message).replaceAll(/\s+/gu, " ");
    core.info(`Could not read whether #${prNumber} waits for the owner: ${cause}`);
    return "unknown";
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

module.exports = { isContractCheck, readChangesOwnerPaths };
