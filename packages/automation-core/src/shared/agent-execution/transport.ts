import { spawn } from "node:child_process";

import type { ProcessExecutor } from "#shared/kernel/index.ts";

import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_OUTPUT_MAX_BYTES,
  MAX_OUTPUT_MAX_BYTES,
  MAX_STDOUT_LINE_BYTES,
} from "./constants.ts";

export interface TransportRequest {
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdinText: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly onStdoutLine?: ((line: string) => void) | undefined;
}

export interface TransportResponse {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly outputCut?: "stdout" | "stderr" | undefined;
}

export interface ExecutionTransport {
  execute(request: TransportRequest): Promise<TransportResponse>;
}

export function resolveMaxOutputBytes(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return DEFAULT_OUTPUT_MAX_BYTES;
  }
  return Math.min(Math.trunc(raw), MAX_OUTPUT_MAX_BYTES);
}

function createLineSplitter(onLine: ((line: string) => void) | undefined): {
  push(chunk: Buffer): void;
  flush(): void;
} {
  let partial: Buffer[] = [];
  let partialBytes = 0;
  let disabled = onLine === undefined;
  const emit = (chunks: readonly Buffer[]) => {
    if (disabled || chunks.length === 0 || onLine === undefined) return;
    try {
      onLine(Buffer.concat(chunks).toString("utf8"));
    } catch {
      disabled = true;
      partial = [];
    }
  };
  const keep = (piece: Buffer) => {
    const kept = piece.subarray(0, MAX_STDOUT_LINE_BYTES - partialBytes);
    if (kept.length === 0) return;
    partial.push(kept);
    partialBytes += kept.length;
  };
  const endLine = (chunks: readonly Buffer[]) => {
    emit(chunks);
    partial = [];
    partialBytes = 0;
  };
  return {
    push(chunk: Buffer): void {
      if (disabled || chunk.length === 0) return;
      let start = 0;
      for (
        let end = chunk.indexOf(10, start);
        end !== -1 && !disabled;
        start = end + 1, end = chunk.indexOf(10, start)
      ) {
        keep(chunk.subarray(start, end));
        endLine(partial.length === 0 ? [Buffer.alloc(0)] : partial);
      }
      if (!disabled && start < chunk.length) {
        keep(chunk.subarray(start));
      }
    },
    flush(): void {
      endLine(partial);
    },
  };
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
    readonly maxOutputBytes?: number | undefined;
    readonly onStdoutLine?: ((line: string) => void) | undefined;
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

    const maxBytes = resolveMaxOutputBytes(options.maxOutputBytes);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let outputCut: "stdout" | "stderr" | undefined;
    const lineSplitter = createLineSplitter(options.onStdoutLine);

    const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      const remaining = Math.max(0, maxBytes - stdoutBytes);
      const kept = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      if (kept.length > 0) {
        stdoutChunks.push(kept);
        stdoutBytes += kept.length;
      }
      lineSplitter.push(chunk);
      if (kept.length < chunk.length) {
        outputCut = "stdout";
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const remaining = Math.max(0, maxBytes - stderrBytes);
      const kept = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      if (kept.length > 0) {
        stderrChunks.push(kept);
        stderrBytes += kept.length;
      }
      if (kept.length < chunk.length) {
        outputCut ??= "stderr";
      }
    });
    child.on("error", (err: Error) => {
      // Why: Node reports an abort before the process ends, and `close` follows: https://nodejs.org/api/child_process.html#child_processspawncommand-args-options
      if (child.pid !== undefined && options.signal?.aborted) return;
      clearTimeout(timer);
      lineSplitter.flush();
      resolve({
        exitCode: 127,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: `${Buffer.concat(stderrChunks).toString("utf8")}\n${err.message}`.trim(),
        timedOut,
        outputCut,
      });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      lineSplitter.flush();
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
        stderrChunks.push(Buffer.from(`\nstdin error: ${err.message}\n`, "utf8"));
      }
    });
    child.stdin.end(options.stdinText);
  });
}

export function createProcessTransport(executor?: ProcessExecutor): ExecutionTransport {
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
        ...(request.maxOutputBytes === undefined ? {} : { maxOutputBytes: request.maxOutputBytes }),
        ...(request.onStdoutLine === undefined ? {} : { onStdoutLine: request.onStdoutLine }),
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
