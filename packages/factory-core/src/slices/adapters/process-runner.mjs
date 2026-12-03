/**
 * Non-shell child_process spawn runner for AgentAdapters (`shell: false`, `stdin` piping).
 */

import { spawn } from "node:child_process";

/** @typedef {import("../../shared/types.js").ProcessRunner} ProcessRunner */

/** @type {ProcessRunner} */
export function runChildProcess(command, args, { cwd, env, stdinText }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd,
      env: { ...env },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
    child.stdin.end(stdinText, "utf8");
  });
}
