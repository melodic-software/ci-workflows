import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { fileURLToPath } from "node:url";

import * as ratchets from "./run.mjs";

const EMPTY_GIT_CONFIG = path.join(
  os.tmpdir(),
  `policy-ratchets-gitconfig-${String(process.pid)}-${String(Math.random()).slice(2)}`,
);

/** `REAL_STANDARDS_ROOT` when set, else this machine's download of standards. */
export const standardsDir =
  process.env.REAL_STANDARDS_ROOT ||
  execFileSync(
    "bash",
    [
      fileURLToPath(
        new URL("../download-standards/checkout.sh", import.meta.url),
      ),
    ],
    { env: { RUNNER_TEMP: os.tmpdir(), ...process.env }, encoding: "utf8" },
  ).trim();

export const engine = await ratchets.loadRatchetEngine(standardsDir);

export const runPolicyRatchets = (options) =>
  ratchets.runPolicyRatchets({ engine, ...options });

before(() => {
  fs.writeFileSync(EMPTY_GIT_CONFIG, "", "utf8");
});

after(() => {
  fs.rmSync(EMPTY_GIT_CONFIG, { force: true });
});

export function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: EMPTY_GIT_CONFIG,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

export function ratchetConfig(ratchets) {
  return JSON.stringify({ schemaVersion: 1, checks: { ratchets } });
}

export function workflowWithInputs(count) {
  const inputs = Array.from(
    { length: count },
    (_, idx) => `      in${String(idx)}:\n        type: string\n`,
  ).join("");
  return `on:\n  workflow_call:\n    inputs:\n${inputs}jobs: {}\n`;
}

/**
 * Commit `baseFiles` as `origin/main`, then write `headFiles` to the working
 * tree. A `{ symlink: target }` value writes a symbolic link.
 * @param {Record<string, string | { symlink: string }>} baseFiles
 * @param {Record<string, string | { symlink: string }>} headFiles
 * @param {(dir: string) => void} run
 */
export function withRepo(baseFiles, headFiles, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "policy-ratchets-cfg-"));
  const write = (files) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (typeof content === "string") fs.writeFileSync(full, content);
      else fs.symlinkSync(content.symlink, full);
    }
  };
  try {
    git(dir, ["init", "-b", "main"]);
    write(baseFiles);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "--allow-empty", "-m", "base"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    write(headFiles);
    git(dir, ["add", "-A"]);
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
