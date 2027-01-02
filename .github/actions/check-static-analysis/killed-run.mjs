import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const ENGINE = path.join(import.meta.dirname, "run.mjs");

async function waitForText(file) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (text !== "") return text;
    await delay(10);
  }
  throw new Error(`${file} did not appear`);
}

export const toolThatWaitsWhen = (condition) => `#!${process.execPath}
const fs = require("node:fs");
if (${condition}) {
  fs.writeFileSync(process.env.TOOL_CALLS, String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
}
console.log('{"issues":[]}');
`;

export const listOwned = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith("sa-run-"));

export async function killKnipRun({ dir, env, signal }) {
  const engine = spawn(process.execPath, [ENGINE, "--tools=knip", "--mode=auto"], {
    cwd: dir,
    env,
    stdio: "ignore",
  });
  const closed = new Promise((resolve) => {
    engine.once("close", (_code, endedBy) => resolve(endedBy));
  });
  const tool = Number(await waitForText(env.TOOL_CALLS));
  engine.kill(signal);
  assert.equal(await closed, signal);
  process.kill(tool, "SIGKILL");
}

export const runNextCheck = ({ dir, env }) =>
  execFileSync(process.execPath, [ENGINE, "--tools=hadolint"], { cwd: dir, env });
