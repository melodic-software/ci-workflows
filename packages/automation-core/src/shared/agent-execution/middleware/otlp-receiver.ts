/**
 * Ephemeral loopback-only OTLP JSON receiver (`127.0.0.1:0`) for capturing harness-emitted traces.
 */

import http from "node:http";

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export interface LocalOtlpReceiver {
  readonly url: string;
  readonly port: number;
  readonly payloads: readonly unknown[];
  close(): Promise<void>;
}

/** Starts a bounded loopback OTLP receiver for test verification and local telemetry collection. */
export async function startLocalOtlpReceiver(options?: {
  readonly maxBodyBytes?: number | undefined;
}): Promise<LocalOtlpReceiver> {
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const payloads: unknown[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let oversized = false;

    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBodyBytes) {
        oversized = true;
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (oversized) {
        res.writeHead(413);
        res.end("Payload Too Large");
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw !== "") {
        try {
          payloads.push(JSON.parse(raw));
        } catch {
          payloads.push(raw);
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ partialSuccess: {} }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected numeric loopback address for OTLP receiver");
  }

  return {
    url: `http://127.0.0.1:${address.port}/v1/traces`,
    port: address.port,
    payloads,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
