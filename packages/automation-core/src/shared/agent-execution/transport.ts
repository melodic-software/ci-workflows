/**
 * Clean ExecutionTransport abstraction replacing `createProcessTerminalAdapter` LSP violations
 * with cohesive process and HTTPS/loopback transports.
 */

import { spawn } from "node:child_process";
import type { ProcessExecutor } from "#shared/kernel/index.ts";
import { validateOtlpEndpoint } from "#shared/telemetry/index.ts";
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_OUTPUT_MAX_BYTES,
} from "./constants.ts";

export interface TransportRequest {
  readonly kind: "process" | "http";
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdinText: string;
  readonly endpointUrl?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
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
  readonly httpStatus?: number | undefined;
}

export interface ExecutionTransport {
  readonly kind: "process" | "http";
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
    kind: "process" as const,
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

export type HttpFetchLike = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly text: () => Promise<string>;
}>;

/** Creates a cohesive OpenAI-compatible HTTP transport validating SSRF rules before sending requests. */
export function createHttpTransport(
  fetchFn?: HttpFetchLike,
): ExecutionTransport {
  const httpFetch: HttpFetchLike = fetchFn ?? ((url, init) => fetch(url, init));
  return Object.freeze({
    kind: "http" as const,
    async execute(request: TransportRequest): Promise<TransportResponse> {
      const targetUrl = validateOtlpEndpoint(request.endpointUrl ?? "", {
        allowInsecureLocalHttp: request.allowInsecureLocalHttp,
      });
      const timeoutMs = request.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
      const combinedSignal =
        request.signal !== undefined
          ? AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs);

      const response = await httpFetch(targetUrl.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(request.headers ?? {}),
        },
        body: request.stdinText,
        signal: combinedSignal,
      });
      const body = await response.text();
      return Object.freeze({
        exitCode: response.ok ? 0 : 1,
        stdout: response.ok ? body : "",
        stderr: response.ok ? "" : `HTTP ${response.status}: ${body}`,
        timedOut: false,
        httpStatus: response.status,
      });
    },
  });
}
