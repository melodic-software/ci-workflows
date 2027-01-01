import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { readLaneCases } from "./cases.mjs";
import { SPEC_LANE } from "./lanes.mjs";
import { plantFault } from "./plant.mjs";
import { runGit } from "./stage.mjs";

const TIMEOUT_MS = 300_000;
const OWNER = "https://github.com/melodic-software";

function passes([command, ...args], cwd) {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
  return new Promise((resolve) => {
    execFile(command, args, { cwd, env, timeout: TIMEOUT_MS }, (error) => resolve(!error));
  });
}

async function checkOut({ repo, headSha }, cwd) {
  fs.mkdirSync(cwd, { recursive: true });
  await runGit(["init", "--quiet"], { cwd });
  const url = `${OWNER}/${repo}`;
  await runGit(["fetch", "--quiet", "--no-tags", "--depth=1", url, headSha], { cwd });
  await runGit(["checkout", "--quiet", "--detach", headSha], { cwd });
  if (fs.existsSync(path.join(cwd, "package-lock.json"))) {
    execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd,
      stdio: "ignore",
    });
  }
}

async function proveFault(caseDef, dir) {
  const { headSha, fault } = caseDef;
  const cwd = path.join(dir, caseDef.id);
  await checkOut(caseDef, cwd);
  const original = await passes(fault.proof.command, cwd);
  const planted = await plantFault(runGit, { cwd, headSha, edits: fault.edits, scratchDir: dir });
  await runGit(["checkout", "--quiet", "--detach", planted], { cwd });
  const ownTests = await passes(fault.proof.command, cwd);
  await runGit(["checkout", "--quiet", headSha, "--", ...fault.proof.testFiles], { cwd });
  const originalTests = await passes(fault.proof.command, cwd);
  return { id: caseDef.id, original, ownTests, originalTests };
}

const isProven = ({ original, ownTests, originalTests }) =>
  original && ownTests && !originalTests;

function describeProof(proof) {
  const word = (passed) => (passed ? "pass" : "fail");
  const { id, original, ownTests, originalTests } = proof;
  const verdict = isProven(proof) ? "proven" : "NOT PROVEN";
  return `${verdict}\t${id}\toriginal ${word(original)}\tfault with its own tests ${word(ownTests)}\tfault with the original tests ${word(originalTests)}`;
}

async function main(args) {
  const { values } = parseArgs({ args, options: { case: { type: "string", default: "" } } });
  const cases = readLaneCases(SPEC_LANE).filter(
    ({ id, fault }) => fault && (values.case === "" || values.case === id),
  );
  if (cases.length === 0) throw new Error(`No case with a fault is named "${values.case}"`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prove-faults-"));
  let isEveryFaultProven = true;
  try {
    for (const caseDef of cases) {
      const proof = await proveFault(caseDef, dir);
      isEveryFaultProven &&= isProven(proof);
      process.stdout.write(`${describeProof(proof)}\n`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exitCode = isEveryFaultProven ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
