/**
 * Loopback-only (`127.0.0.1`) HTTP dashboard server for `factory-monitor`.
 * Enforces strict Content-Security-Policy, XSS escaping, and read-only GET/HEAD semantics.
 */

import http from "node:http";
import type { KpiRollup } from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  FactoryDashboardOptions,
  FleetStatusReport,
  RateLimitBudgetState,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import { renderDashboardHtml } from "./html-renderer.ts";

const LOOPBACK_HOST = "127.0.0.1";
const CSP_HEADER =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

/**
 * Validate that the bind host is strictly IPv4 loopback `127.0.0.1`.
 */
export function assertLoopbackHost(host: string): void {
  if (host !== LOOPBACK_HOST) {
    throw new RangeError(
      `Web UI must bind strictly to ${LOOPBACK_HOST} (refused host "${host}")`,
    );
  }
}

export interface DashboardSnapshot {
  readonly status: FleetStatusReport;
  readonly bottlenecks: BottlenecksReport;
  readonly traces: TraceQueryReport;
  readonly worktrees?: WorktreeAuditReport | null;
  readonly budget?: RateLimitBudgetState;
  readonly history?: readonly KpiRollup[];
}

export interface StartDashboardServerOptions {
  readonly getSnapshot: () => DashboardSnapshot;
  readonly host?: string;
  readonly port?: number;
  readonly createServer?: typeof http.createServer;
  readonly renderOptions?: FactoryDashboardOptions;
}

export interface DashboardServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

/**
 * Start the read-only loopback HTTP dashboard server.
 */
export function startDashboardServer(
  options: StartDashboardServerOptions,
): Promise<DashboardServerHandle> {
  const host = options.host ?? LOOPBACK_HOST;
  assertLoopbackHost(host);
  const port = options.port ?? 0;
  const createServer = options.createServer ?? http.createServer;

  const sendResponse = (
    res: http.ServerResponse,
    statusCode: number,
    contentType: string,
    body: string,
    headOnly: boolean,
  ): void => {
    res.writeHead(statusCode, {
      "content-type": contentType,
      "content-length": String(Buffer.byteLength(body)),
      "content-security-policy": CSP_HEADER,
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "cache-control": "no-store",
    });
    res.end(headOnly ? "" : body);
  };

  const server = createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendResponse(
        res,
        405,
        "application/json; charset=utf-8",
        JSON.stringify({ error: "Method Not Allowed (read-only dashboard)" }),
        false,
      );
      return;
    }

    const addr = server.address();
    const listeningPort = typeof addr === "object" && addr ? addr.port : null;
    const rawHost =
      typeof req.headers.host === "string"
        ? req.headers.host.trim().toLowerCase()
        : "";
    const isExpectedLoopbackHost =
      listeningPort !== null &&
      (rawHost === `${LOOPBACK_HOST}:${listeningPort}` ||
        rawHost === `localhost:${listeningPort}`);
    if (!isExpectedLoopbackHost) {
      sendResponse(
        res,
        421,
        "application/json; charset=utf-8",
        JSON.stringify({ error: "Misdirected Request (invalid Host header)" }),
        false,
      );
      return;
    }

    const url = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
    const snap = options.getSnapshot();
    const headOnly = method === "HEAD";

    if (url.pathname === "/" || url.pathname === "/index.html") {
      sendResponse(
        res,
        200,
        "text/html; charset=utf-8",
        renderDashboardHtml(snap, options.renderOptions),
        headOnly,
      );
      return;
    }
    if (url.pathname === "/api/status") {
      sendResponse(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify(snap.status),
        headOnly,
      );
      return;
    }
    if (url.pathname === "/api/bottlenecks") {
      sendResponse(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify(snap.bottlenecks),
        headOnly,
      );
      return;
    }
    if (url.pathname === "/api/traces") {
      sendResponse(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify(snap.traces),
        headOnly,
      );
      return;
    }
    if (url.pathname === "/api/worktrees") {
      sendResponse(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify(snap.worktrees ?? null),
        headOnly,
      );
      return;
    }
    if (url.pathname === "/api/health") {
      sendResponse(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify({
          schemaVersion: 1,
          ok: true,
          host,
          budget: snap.budget ?? null,
        }),
        headOnly,
      );
      return;
    }

    sendResponse(
      res,
      404,
      "application/json; charset=utf-8",
      JSON.stringify({ error: "Not Found" }),
      headOnly,
    );
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, LOOPBACK_HOST, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string" || addr.address !== LOOPBACK_HOST) {
        server.close();
        reject(new Error(`Server did not bind to ${LOOPBACK_HOST}`));
        return;
      }
      resolve({
        url: `http://${LOOPBACK_HOST}:${addr.port}`,
        host: addr.address,
        port: addr.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
