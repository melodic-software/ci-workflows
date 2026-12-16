/**
 * Loopback-only (`127.0.0.1` or `::1`) HTTP dashboard server for `automation-console`.
 * Enforces strict Content-Security-Policy, Host DNS-rebinding guards, same-origin + CSRF checks,
 * recursive secret scrubbing, real-time SSE `/api/events`, run-artifact inspection, and HIL routes.
 */

import http from "node:http";
import type { AutomationDashboardOptions } from "../../shared/types.ts";
import { CONSOLE_CLIENT_SCRIPT } from "./console-client.ts";
import {
  type HilRouteOptions,
  handleHilDispatchPost,
  handleHilSignalPost,
  handleSessionGet,
} from "./hil-routes.ts";
import {
  buildDashboardViewModel,
  renderDashboardHtml,
} from "./html-renderer.ts";
import {
  assertLoopbackHost,
  formatLoopbackUrl,
  generateBootCsrfToken,
  isExpectedLoopbackHost,
} from "./loopback-security.ts";
import {
  createSnapshotRenderCache,
  type DashboardSnapshot,
} from "./render-cache.ts";
import { handleRunArtifactsRoute } from "./run-artifacts-route.ts";
import { scrubSecrets } from "./secret-scrub.ts";
import {
  type CollectionSettingsChange,
  handleSettingsPost,
} from "./settings-route.ts";
import { createSseEventHub, type SseEventHub } from "./sse-events.ts";

export { assertLoopbackHost, type DashboardSnapshot };

const LOOPBACK_HOST = "127.0.0.1";
const CSP_HEADER =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const HTML_ROUTES = new Set(["/", "/index.html", "/trends.html"]);
const JSON_TYPE = "application/json; charset=utf-8";
const JS_TYPE = "application/javascript; charset=utf-8";

export interface StartDashboardServerOptions {
  readonly getSnapshot: () => DashboardSnapshot;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly createServer?: typeof http.createServer | undefined;
  readonly renderOptions?: AutomationDashboardOptions | undefined;
  /** Enables `POST /settings`; throws `RangeError` to reject a change. */
  readonly updateCollection?:
    | ((change: CollectionSettingsChange) => void)
    | undefined;
  readonly lifecycleEventsPath?: string | undefined;
  readonly runArtifactsDir?: string | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly tailPollIntervalMs?: number | undefined;
  readonly maxSseSubscribers?: number | undefined;
  readonly maxEventRingBuffer?: number | undefined;
  readonly hil?: HilRouteOptions | undefined;
}

export interface DashboardServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly csrfToken: string;
  readonly publishEvent: SseEventHub["publishEvent"];
  readonly close: () => Promise<void>;
}

/**
 * Start the loopback HTTP dashboard server with SSE streaming, artifact inspection, and HIL routes.
 */
export function startDashboardServer(
  options: StartDashboardServerOptions,
): Promise<DashboardServerHandle> {
  const host = options.host ?? LOOPBACK_HOST;
  assertLoopbackHost(host);
  const port = options.port ?? 0;
  const createServer = options.createServer ?? http.createServer;
  const csrfToken = generateBootCsrfToken();
  const ensureRenderCache = createSnapshotRenderCache();

  const sseHub = createSseEventHub({
    lifecycleEventsPath: options.lifecycleEventsPath,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    tailPollIntervalMs: options.tailPollIntervalMs,
    maxSubscribers: options.maxSseSubscribers,
    maxRingBuffer: options.maxEventRingBuffer,
    cspHeader: CSP_HEADER,
  });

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

  const sendScrubbedJson = (
    res: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    headOnly = false,
  ): void => {
    sendResponse(
      res,
      statusCode,
      JSON_TYPE,
      JSON.stringify(scrubSecrets(payload)),
      headOnly,
    );
  };

  const server = createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    const updateCollection = options.updateCollection;
    const isAllowedPost =
      method === "POST" &&
      ((updateCollection !== undefined && pathname === "/settings") ||
        pathname === "/api/hil/dispatch" ||
        pathname === "/api/hil/signal");

    if (method !== "GET" && method !== "HEAD" && !isAllowedPost) {
      sendScrubbedJson(res, 405, {
        error: "Method Not Allowed (read-only dashboard)",
      });
      return;
    }

    const addr = server.address();
    const listeningPort = typeof addr === "object" && addr ? addr.port : null;
    if (
      listeningPort === null ||
      !isExpectedLoopbackHost(req.headers.host, listeningPort)
    ) {
      sendScrubbedJson(res, 421, {
        error: "Misdirected Request (invalid Host header)",
      });
      return;
    }

    if (method === "POST") {
      if (pathname === "/settings" && updateCollection) {
        handleSettingsPost(req, {
          port: listeningPort,
          csrfToken,
          apply: updateCollection,
          sendJson: (code, error) => sendScrubbedJson(res, code, { error }),
          redirect: (location) => {
            res.writeHead(303, { location, "cache-control": "no-store" });
            res.end();
          },
        });
        return;
      }
      const hilCtx = {
        port: listeningPort,
        csrfToken,
        sseHub,
        hil: options.hil,
        sendJson: (code: number, payload: Record<string, unknown>) =>
          sendScrubbedJson(res, code, payload),
      };
      if (pathname === "/api/hil/dispatch") {
        void handleHilDispatchPost(req, hilCtx);
        return;
      }
      if (pathname === "/api/hil/signal") {
        void handleHilSignalPost(req, hilCtx);
        return;
      }
    }

    const url = new URL(req.url ?? "/", formatLoopbackUrl(host, listeningPort));
    const headOnly = method === "HEAD";

    if (url.pathname === "/app.js") {
      sendResponse(res, 200, JS_TYPE, CONSOLE_CLIENT_SCRIPT, headOnly);
      return;
    }
    if (url.pathname === "/api/events") {
      if (headOnly) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-content-type-options": "nosniff",
          "x-accel-buffering": "no",
          "content-security-policy": CSP_HEADER,
        });
        res.end();
        return;
      }
      sseHub.handleRequest(req, res);
      return;
    }
    if (url.pathname === "/api/session") {
      handleSessionGet(req, {
        port: listeningPort,
        csrfToken,
        sseHub,
        hil: options.hil,
        sendJson: (code, payload) =>
          sendResponse(res, code, JSON_TYPE, JSON.stringify(payload), headOnly),
      });
      return;
    }

    const artifactsResp = handleRunArtifactsRoute(pathname, {
      runArtifactsDir: options.runArtifactsDir,
      lifecycleEventsPath: options.lifecycleEventsPath,
      getBufferedEvents: sseHub.getBufferedEvents,
    });
    if (artifactsResp) {
      sendResponse(
        res,
        artifactsResp.status,
        JSON_TYPE,
        JSON.stringify(artifactsResp.body),
        headOnly,
      );
      return;
    }

    const snap = options.getSnapshot();
    const liveIntervalMs = snap.collector?.collection?.pollIntervalMs;
    const effectiveRenderOptions: AutomationDashboardOptions = {
      apiStateUrl: "/api/state",
      ...options.renderOptions,
      ...(options.renderOptions?.refreshIntervalSec && liveIntervalMs
        ? { refreshIntervalSec: Math.max(1, Math.round(liveIntervalMs / 1000)) }
        : {}),
    };

    if (HTML_ROUTES.has(url.pathname)) {
      const cache = ensureRenderCache(snap);
      const renderStart = performance.now();
      const extras = { liveConsole: true, csrfToken };
      const html = url.search
        ? renderDashboardHtml(
            scrubSecrets(snap) as DashboardSnapshot,
            effectiveRenderOptions,
            url.searchParams,
            extras,
          )
        : (cache.html ??
          renderDashboardHtml(
            scrubSecrets(snap) as DashboardSnapshot,
            effectiveRenderOptions,
            new URLSearchParams(),
            extras,
          ));
      if (!url.search) cache.html = html;
      res.setHeader(
        "Server-Timing",
        `render;dur=${(performance.now() - renderStart).toFixed(2)}`,
      );
      sendResponse(res, 200, "text/html; charset=utf-8", html, headOnly);
      return;
    }
    if (url.pathname === "/api/state") {
      const cache = ensureRenderCache(snap);
      if (cache.stateJson === undefined) {
        const viewModel = buildDashboardViewModel(snap, {
          title: "Repository automation",
          ...effectiveRenderOptions,
        });
        cache.stateJson = JSON.stringify(scrubSecrets(viewModel));
      }
      sendResponse(res, 200, JSON_TYPE, cache.stateJson, headOnly);
      return;
    }
    if (url.pathname === "/api/status") {
      sendScrubbedJson(res, 200, snap.status, headOnly);
      return;
    }
    if (url.pathname === "/api/bottlenecks") {
      const cache = ensureRenderCache(snap);
      if (cache.bottlenecksJson === undefined) {
        const viewModel = buildDashboardViewModel(snap, effectiveRenderOptions);
        const sanitizedBottlenecks = viewModel.snapshot.bottlenecks;
        const payload = {
          ...sanitizedBottlenecks,
          mainRedDurationMs:
            sanitizedBottlenecks.mainRedDurationMs ??
            viewModel.snapshot.mainRedDurationMs ??
            null,
          mainRedByRepo:
            sanitizedBottlenecks.mainRedByRepo &&
            sanitizedBottlenecks.mainRedByRepo.length > 0
              ? sanitizedBottlenecks.mainRedByRepo
              : viewModel.snapshot.mainRedByRepo,
          spendBreakdown: viewModel.spendBreakdown,
          wasteSummary: viewModel.wasteSummary,
        };
        cache.bottlenecksJson = JSON.stringify(scrubSecrets(payload));
      }
      sendResponse(res, 200, JSON_TYPE, cache.bottlenecksJson, headOnly);
      return;
    }
    if (url.pathname === "/api/traces") {
      sendScrubbedJson(res, 200, snap.traces, headOnly);
      return;
    }
    if (url.pathname === "/api/worktrees") {
      sendScrubbedJson(res, 200, snap.worktrees ?? null, headOnly);
      return;
    }
    if (url.pathname === "/healthz" || url.pathname === "/api/health") {
      const cycleCount = snap.collector?.cycleCount ?? 0;
      const initializing =
        snap.collector !== null &&
        snap.collector !== undefined &&
        snap.collector.discoveryMode !== "offline" &&
        cycleCount === 0;
      sendScrubbedJson(
        res,
        200,
        {
          schemaVersion: 1,
          ok: true,
          initializing,
          cycleCount,
          host,
          port: listeningPort,
          observedAt: snap.status.observedAt,
          repoCount: snap.status.summary.repoCount,
          budget: snap.budget ?? null,
          collection: snap.collector?.collection ?? null,
          collector: snap.collector ?? null,
        },
        headOnly,
      );
      return;
    }

    sendScrubbedJson(res, 404, { error: "Not Found" }, headOnly);
  });

  return new Promise((resolve, reject) => {
    const onListenError = (err: Error): void => {
      sseHub.close();
      reject(err);
    };
    server.once("error", onListenError);
    server.listen(port, host, () => {
      server.removeListener("error", onListenError);
      const addr = server.address();
      if (!addr || typeof addr === "string" || addr.address !== host) {
        sseHub.close();
        server.close();
        reject(new Error(`Server did not bind to ${host}`));
        return;
      }
      resolve({
        url: formatLoopbackUrl(addr.address, addr.port),
        host: addr.address,
        port: addr.port,
        csrfToken,
        publishEvent: sseHub.publishEvent,
        close: () =>
          new Promise<void>((done) => {
            sseHub.close();
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
