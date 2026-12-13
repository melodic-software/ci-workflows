import { parentPort, workerData } from "node:worker_threads";
import {
  createLocalWorktreeCollector,
  type LocalWorktreeAuditInput,
  type LocalWorktreeCollectorOptions,
} from "./local-worktree-collector.ts";

const { options, input } = workerData as {
  options: LocalWorktreeCollectorOptions;
  input: LocalWorktreeAuditInput;
};
parentPort?.postMessage(
  createLocalWorktreeCollector(options).auditIfDue(input),
);
