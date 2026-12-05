/**
 * Non-shell child_process spawn runner for AgentAdapters (`shell: false`, `stdin` piping),
 * with deterministic SIGTERM -> SIGKILL timeout and AbortSignal cancellation before resolving.
 */

import { spawn } from "node:child_process";

/** @typedef {import("../../shared/types.js").ProcessRunner} ProcessRunner */

const SIGKILL_GRACE_MS = 200;

/** @type {ProcessRunner} */
export function runChildProcess(
  command,
  args,
  { cwd, env, stdinText, signal, timeoutMs },
) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd,
      env: { ...env },
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timeoutTimer;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let killTimer;

    const clearTimers = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const terminateChild = () => {
      timedOut = true;
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
      }
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill("SIGKILL");
          }
        }, SIGKILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    const onAbort = () => {
      terminateChild();
    };

    if (signal?.aborted) {
      terminateChild();
    } else if (signal !== undefined) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (
      typeof timeoutMs === "number" &&
      Number.isFinite(timeoutMs) &&
      timeoutMs > 0
    ) {
      timeoutTimer = setTimeout(terminateChild, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(
        timedOut
          ? { exitCode: 124, stdout, stderr, timedOut: true }
          : { exitCode: code ?? 1, stdout, stderr },
      );
    });
    child.stdin.end(stdinText, "utf8");
  });
}
