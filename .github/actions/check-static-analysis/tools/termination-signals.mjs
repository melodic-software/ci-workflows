import os from "node:os";

export const DEFERRED_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP"]);
let signalsDeferred = false;

export function deferTerminationSignals() {
  if (signalsDeferred) return;
  signalsDeferred = true;
  for (const signal of DEFERRED_SIGNALS) {
    process.on(signal, () => process.exit(128 + os.constants.signals[signal]));
  }
}
