/**
 * Clean ExecutionTransport abstraction replacing `createProcessTerminalAdapter` LSP violations
 * with a cohesive process transport.
 */

import { spawn } from "node:child_process";
import type { ProcessExecutor } from "#shared/kernel/index.ts";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_OUTPUT_MAX_BYTES,
} from "./constants.ts";

export interface TransportRequest {
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdinText: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface TransportResponse {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** The stream that lost output past the size cap; `stdout` when both did. */
  readonly outputCut?: "stdout" | "stderr" | undefined;
}

export interface ExecutionTransport {
  execute(request: TransportRequest): Promise<TransportResponse>;
}

function defaultSpawnExecutor(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly stdinText: string;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly outputCut: "stdout" | "stderr" | undefined;
}> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      signal: options.signal,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputCut: "stdout" | "stderr" | undefined;

    const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes < DEFAULT_OUTPUT_MAX_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      } else {
        outputCut = "stdout";
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes < DEFAULT_OUTPUT_MAX_BYTES) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      } else {
        outputCut ??= "stderr";
      }
    });
    child.on("error", (err: Error) => {
      clearTimeout(timer);
      resolve({
        exitCode: 127,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr:
          `${Buffer.concat(stderrChunks).toString("utf8")}\n${err.message}`.trim(),
        timedOut,
        outputCut,
      });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        outputCut,
      });
    });

    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") {
        stderrChunks.push(
          Buffer.from(`\nstdin error: ${err.message}\n`, "utf8"),
        );
      }
    });
    child.stdin.end(options.stdinText);
  });
}

/** Creates a cohesive child-process transport with optional injected `ProcessExecutor` for tests. */
export function createProcessTransport(
  executor?: ProcessExecutor,
): ExecutionTransport {
  const run = executor ?? defaultSpawnExecutor;
  return Object.freeze({
    async execute(request: TransportRequest): Promise<TransportResponse> {
      const command = request.command ?? "";
      if (command.trim() === "") {
        return Object.freeze({
          exitCode: 127,
          stdout: "",
          stderr: "Process transport requires non-empty command",
          timedOut: false,
        });
      }
      const raw = await run(command, request.args ?? [], {
        cwd: request.cwd,
        env: request.env,
        stdinText: request.stdinText,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      });
      return Object.freeze({
        exitCode: raw.exitCode,
        stdout: raw.stdout,
        stderr: raw.stderr,
        timedOut: Boolean(raw.timedOut),
        ...(raw.outputCut ? { outputCut: raw.outputCut } : {}),
      });
    },
  });
}
