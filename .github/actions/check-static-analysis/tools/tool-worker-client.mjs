import { fork } from "node:child_process";
import os from "node:os";

import { DEFERRED_SIGNALS } from "./termination-signals.mjs";

export async function withDeferredWorkerSignals(run) {
  let receivedSignal = null;
  const listeners = DEFERRED_SIGNALS.map((signal) => {
    const listener = () => {
      if (receivedSignal === null) receivedSignal = signal;
    };
    process.on(signal, listener);
    return [signal, listener];
  });
  try {
    return await run(() => receivedSignal !== null);
  } finally {
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
    if (receivedSignal !== null) {
      process.exit(128 + os.constants.signals[receivedSignal]);
    }
  }
}

export function runToolInWorker(workerPath, payload) {
  return new Promise((resolve, reject) => {
    const child = fork(workerPath, [], { silent: true });
    const stdoutChunks = [];
    const stderrChunks = [];
    let response = null;
    let settled = false;

    const finish = (handler) => {
      if (settled) return;
      settled = true;
      handler();
    };

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("message", (message) => {
      response = message;
    });

    child.on("error", (error) => {
      finish(() => reject(error));
    });

    child.on("close", (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (response && typeof response.ok === "boolean") {
        if (response.ok) {
          finish(() => resolve({ result: response.result, stdout, stderr }));
        } else {
          finish(() => reject(new Error(response.errorMessage || "static-analysis worker failed")));
        }
        return;
      }
      const detail = stderr.trim();
      const suffix = detail ? `: ${detail}` : "";
      const exitReason = signal ? `signal ${signal}` : `exit ${String(code)}`;
      finish(() => reject(new Error(`static-analysis worker exited (${exitReason})${suffix}`)));
    });

    child.send(payload);
  });
}
