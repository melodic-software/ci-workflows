/**
 * Loopback-only (`127.0.0.1`) HTTP dashboard server for `factory-monitor`.
 * Enforces strict Content-Security-Policy, XSS escaping, and read-only GET/HEAD semantics.
 */

import http from "node:http";
import { renderDashboardHtml } from "./html-renderer.mjs";

const LOOPBACK_HOST = "127.0.0.1";
const CSP_HEADER =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

/**
 * Validate that the bind host is strictly IPv4 loopback `127.0.0.1`.
 * @param {string} host
 */
export function assertLoopbackHost(host) {
  if (host !== LOOPBACK_HOST) {
    throw new RangeError(
      `Web UI must bind strictly to ${LOOPBACK_HOST} (refused host "${host}")`,
    );
  }
}

/**
 * Start the read-only loopback HTTP dashboard server.
 * @param {{
 *   readonly getSnapshot: () => {
 *     readonly status: import("../../shared/types.js").FleetStatusReport;
 *     readonly bottlenecks: import("../../shared/types.js").BottlenecksReport;
 *     readonly traces: import("../../shared/types.js").TraceQueryReport;
 *     readonly worktrees?: import("../../shared/types.js").WorktreeAuditReport | null;
 *     readonly budget?: import("../../shared/types.js").RateLimitBudgetState;
 *   };
 *   readonly host?: string;
 *   readonly port?: number;
 *   readonly createServer?: typeof http.createServer;
 * }} options
 * @returns {Promise<{
 *   readonly url: string;
 *   readonly host: string;
 *   readonly port: number;
 *   readonly close: () => Promise<void>;
 * }>}
 */
export function startDashboardServer(options) {
  const host = options.host ?? LOOPBACK_HOST;
  assertLoopbackHost(host);
  const port = options.port ?? 0;
  const createServer = options.createServer ?? http.createServer;

  const sendResponse = (
    /** @type {http.ServerResponse} */ res,
    /** @type {number} */ statusCode,
    /** @type {string} */ contentType,
    /** @type {string} */ body,
    /** @type {boolean} */ headOnly,
  ) => {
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
    const port = typeof addr === "object" && addr ? addr.port : null;
    const rawHost =
      typeof req.headers.host === "string"
        ? req.headers.host.trim().toLowerCase()
        : "";
    const isExpectedLoopbackHost =
      port !== null &&
      (rawHost === `${LOOPBACK_HOST}:${port}` ||
        rawHost === `localhost:${port}`);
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
        renderDashboardHtml(snap),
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
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
