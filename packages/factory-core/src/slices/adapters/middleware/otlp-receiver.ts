/**
 * Local loopback OTLP/HTTP capture middleware (`withOtlpReceiver`):
 * Runs an ephemeral `127.0.0.1:0` OTLP/JSON receiver for `/v1/traces` and `/v1/logs`,
 * strips inherited `OTEL_*` overrides, injects provider-declarative telemetry env,
 * scans captured JSONL for credentials, and writes an isolated `0600` `otel.jsonl`.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";

import { ok } from "#shared/result.ts";
import { ADAPTER_OUTPUT_FILES } from "../adapter-constants.mjs";
import {
  holdsCredential,
  writeIsolatedOutputFile,
} from "../adapter-security.mjs";
import type { AgentMiddleware } from "../pipeline-types.ts";
import { getProviderMetadata } from "../provider-catalog.ts";

export const OTLP_LOOPBACK_HOST = "127.0.0.1";
export const MAX_OTLP_CAPTURE_BYTES = 60 * 1024 * 1024;
const CLOSE_GRACE_MS = 2000;

export const INHERITED_OTEL_ENV_PATTERN =
  /^(?:OTEL_|CLAUDE_CODE_OTEL_|BETA_TRACING_ENDPOINT$|ENABLE_BETA_TRACING_DETAILED$)/u;

const SIGNAL_FIELDS: ReadonlyMap<string, string> = new Map([
  ["/v1/traces", "resourceSpans"],
  ["/v1/logs", "resourceLogs"],
]);

const STRIPPED_ATTRIBUTE_KEY = "user.id";

const OTLP_WARNINGS = Object.freeze({
  start:
    "the telemetry receiver did not start, so this leg ran without telemetry",
  empty: "the telemetry receiver got nothing from this leg",
  capped:
    "the telemetry limit was reached, so part of this leg's telemetry is left out",
  credential: "the leg's telemetry held a credential and is left out",
  failed: "the leg's telemetry could not be kept",
});

class ReceiverRefusedError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface LocalOtlpReceiverHandle {
  readonly endpoint: string;
  readonly stop: () => Promise<{
    readonly text: string;
    readonly dropped: number;
  }>;
}

export interface LocalOtlpReceiverOptions {
  readonly maxBytes?: number;
  readonly graceMs?: number;
  readonly createServer?: typeof http.createServer;
}

export interface OtlpReceiverMiddlewareOptions
  extends LocalOtlpReceiverOptions {
  readonly startReceiver?: (
    options?: LocalOtlpReceiverOptions,
  ) => Promise<LocalOtlpReceiverHandle>;
  readonly outputDir?: string;
}

function decompressBody(
  body: Buffer,
  encoding: string,
  maxBytes: number,
): Promise<Buffer> {
  if (encoding === "" || encoding === "identity") return Promise.resolve(body);
  if (encoding !== "gzip") {
    return Promise.reject(
      new ReceiverRefusedError(415, "unsupported content encoding"),
    );
  }
  return new Promise((resolve, reject) => {
    zlib.gunzip(body, { maxOutputLength: maxBytes }, (error, out) => {
      if (error === null) resolve(out);
      else if (
        (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE"
      ) {
        reject(new ReceiverRefusedError(413, "request too large"));
      } else {
        reject(new ReceiverRefusedError(400, "request is not gzip"));
      }
    });
  });
}

function isStrippedOtlpAttribute(entry: unknown): boolean {
  return (
    entry !== null &&
    typeof entry === "object" &&
    !Array.isArray(entry) &&
    (entry as Record<string, unknown>).key === STRIPPED_ATTRIBUTE_KEY
  );
}

function stripUserIdAttributes(root: unknown): boolean {
  let stripped = false;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item !== null && typeof item === "object") stack.push(item);
      }
      continue;
    }
    const record = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (key === "attributes" && Array.isArray(value)) {
        const filtered = value.filter(
          (entry) => !isStrippedOtlpAttribute(entry),
        );
        if (filtered.length !== value.length) {
          record[key] = filtered;
          stripped = true;
        }
        stack.push(filtered);
      } else if (value !== null && typeof value === "object") {
        stack.push(value);
      }
    }
  }
  return stripped;
}

function normalizeOtlpLine(text: string, field: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ReceiverRefusedError(400, "request is not JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ReceiverRefusedError(400, "request is not a JSON object");
  }
  const items = (parsed as Record<string, unknown>)[field];
  if (items === undefined || (Array.isArray(items) && items.length === 0)) {
    return "";
  }
  if (!Array.isArray(items)) {
    throw new ReceiverRefusedError(400, "request is malformed");
  }
  if (stripUserIdAttributes(parsed)) {
    return `${JSON.stringify(parsed)}\n`;
  }
  return `${text.replace(/[\r\n]+/gu, " ").trim()}\n`;
}

function writeJsonReply(
  response: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

function readRequestBody(
  request: http.IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= maxBytes) chunks.push(chunk);
      else chunks.length = 0;
    });
    request.on("end", () => {
      if (bytes > maxBytes) {
        reject(new ReceiverRefusedError(413, "request too large"));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    request.on("error", reject);
  });
}

/**
 * Start a loopback-only OTLP/HTTP JSON receiver on `127.0.0.1:0`.
 * `stop()` never rejects and resolves to `{ text, dropped }`.
 */
export function startLocalOtlpReceiver(
  options: LocalOtlpReceiverOptions = {},
): Promise<LocalOtlpReceiverHandle> {
  const maxBytes = options.maxBytes ?? MAX_OTLP_CAPTURE_BYTES;
  const graceMs = options.graceMs ?? CLOSE_GRACE_MS;
  const createServer = options.createServer ?? http.createServer;

  const lines: string[] = [];
  let kept = 0;
  let dropped = 0;
  let stopped = false;

  const accept = async (request: http.IncomingMessage): Promise<void> => {
    const field = SIGNAL_FIELDS.get(request.url ?? "");
    if (field === undefined) {
      throw new ReceiverRefusedError(404, "unknown path");
    }
    if (request.method !== "POST") {
      throw new ReceiverRefusedError(405, "POST only");
    }
    const contentType = String(request.headers["content-type"] ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== "application/json") {
      throw new ReceiverRefusedError(415, "only application/json is accepted");
    }
    const encoding = String(
      request.headers["content-encoding"] ?? "",
    ).toLowerCase();
    const raw = await readRequestBody(request, maxBytes);
    const body = await decompressBody(raw, encoding, maxBytes);
    const line = normalizeOtlpLine(body.toString("utf8"), field);
    if (line === "" || stopped) return;
    const bytes = Buffer.byteLength(line);
    if (kept + bytes > maxBytes) {
      throw new ReceiverRefusedError(413, "telemetry limit reached");
    }
    kept += bytes;
    lines.push(line);
  };

  const server = createServer((request, response) => {
    response.on("error", () => {});
    accept(request)
      .then(
        () => writeJsonReply(response, 200, {}),
        (error: unknown) => {
          const refused = error instanceof ReceiverRefusedError;
          if (refused && error.status === 413) dropped += 1;
          writeJsonReply(response, refused ? error.status : 500, {
            message: refused ? error.message : "request failed",
          });
        },
      )
      .catch(() => {});
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, OTLP_LOOPBACK_HOST, () => {
      server.removeListener("error", reject);
      server.on("error", () => {});
      const addr = server.address() as AddressInfo | null;
      if (addr === null || addr.address !== OTLP_LOOPBACK_HOST) {
        server.close();
        reject(new Error("the receiver is not on the loopback address"));
        return;
      }
      server.unref();
      let stopping: Promise<{
        readonly text: string;
        readonly dropped: number;
      }> | null = null;
      const stop = () => {
        stopping ??= new Promise((done) => {
          const finish = () => {
            stopped = true;
            clearTimeout(timer);
            done(Object.freeze({ text: lines.join(""), dropped }));
          };
          const timer = setTimeout(() => server.closeAllConnections(), graceMs);
          timer.unref?.();
          server.close(finish);
          server.closeIdleConnections();
        });
        return stopping;
      };
      resolve(
        Object.freeze({
          endpoint: `http://${OTLP_LOOPBACK_HOST}:${addr.port}`,
          stop,
        }),
      );
    });
  });
}

/**
 * GoF middleware that captures OTLP/HTTP traces & logs from the agent subprocess on `127.0.0.1:0`,
 * strips inherited `OTEL_*` overrides, scans for credentials, and writes `otel.jsonl` (`0600`).
 * Receiver errors emit `ctx.metadata.telemetryWarning` and never alter the adapter outcome.
 */
export function withOtlpReceiver(
  options: OtlpReceiverMiddlewareOptions = {},
): AgentMiddleware {
  const start = options.startReceiver ?? startLocalOtlpReceiver;

  return async function otlpReceiverMiddleware(ctx, next) {
    let receiver: LocalOtlpReceiverHandle | null = null;
    try {
      receiver = await start(options);
    } catch {
      ctx.metadata.telemetryWarning = OTLP_WARNINGS.start;
    }

    if (receiver !== null) {
      ctx.envUnsetPatterns.push(INHERITED_OTEL_ENV_PATTERN);
      const providerOtlpEnv = getProviderMetadata(ctx.providerId).otlpEnv;
      Object.assign(ctx.envOverrides, providerOtlpEnv, {
        OTEL_TRACES_EXPORTER: "otlp",
        OTEL_LOGS_EXPORTER: "otlp",
        OTEL_METRICS_EXPORTER: "none",
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
      });
    }

    let result: Awaited<ReturnType<typeof next>>;
    try {
      result = await next(ctx);
    } finally {
      if (receiver !== null) {
        try {
          const { text, dropped } = await receiver.stop();
          if (holdsCredential(text, ctx.secretValues)) {
            ctx.metadata.otelFile = "";
            ctx.metadata.telemetryWarning = OTLP_WARNINGS.credential;
          } else {
            const capped = dropped > 0 ? OTLP_WARNINGS.capped : "";
            if (text === "") {
              ctx.metadata.otelFile = "";
              ctx.metadata.telemetryWarning = capped || OTLP_WARNINGS.empty;
            } else {
              const outDir = options.outputDir ?? ctx.outputDir;
              const otelFile = writeIsolatedOutputFile(
                ADAPTER_OUTPUT_FILES.OTEL,
                text,
                outDir,
              );
              ctx.metadata.otelFile = otelFile;
              if (capped !== "") {
                ctx.metadata.telemetryWarning = capped;
              }
            }
          }
        } catch {
          ctx.metadata.otelFile = "";
          ctx.metadata.telemetryWarning = OTLP_WARNINGS.failed;
        }
      }
    }

    const otelFile = ctx.metadata.otelFile as string | undefined;
    if (result.ok && otelFile && otelFile !== "") {
      return ok(Object.freeze({ ...result.value, otelFile }));
    }
    return result;
  };
}
