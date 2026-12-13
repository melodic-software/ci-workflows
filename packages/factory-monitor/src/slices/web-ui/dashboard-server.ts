/**
 * Loopback-only (`127.0.0.1`) HTTP dashboard server for `factory-monitor`.
 * Enforces strict Content-Security-Policy, XSS escaping, and GET/HEAD-only routes apart from
 * the opt-in same-origin `POST /settings` collection control.
 * Serves native HTML on `/` and `/lane-factory-trends.html`, decoupled JSON view model on `/api/state`,
 * and health status on `/healthz` and `/api/health`.
 */

import http from "node:http";
import type { KpiRollup } from "@melodic-software/factory-core";
import type {
  BottlenecksReport,
  CollectorMetadata,
  FactoryDashboardOptions,
  FleetStatusReport,
  RateLimitBudgetState,
  RepoConventionSummary,
  RepoMainRedBreakdown,
  TraceQueryReport,
  WorktreeAuditReport,
} from "../../shared/types.ts";
import {
  buildDashboardViewModel,
  renderDashboardHtml,
} from "./html-renderer.ts";
import {
  type CollectionSettingsChange,
  handleSettingsPost,
} from "./settings-route.ts";

const LOOPBACK_HOST = "127.0.0.1";
const CSP_HEADER =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const HTML_ROUTES = new Set(["/", "/index.html", "/lane-factory-trends.html"]);
const JSON_TYPE = "application/json; charset=utf-8";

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
  readonly budget?: RateLimitBudgetState | null;
  readonly history?: readonly KpiRollup[];
  readonly repoConventions?: readonly RepoConventionSummary[];
  readonly collector?: CollectorMetadata | null;
  readonly mainRedDurationMs?: number | null;
  readonly mainRedByRepo?: readonly RepoMainRedBreakdown[];
}

export interface StartDashboardServerOptions {
  readonly getSnapshot: () => DashboardSnapshot;
  readonly host?: string;
  readonly port?: number;
  readonly createServer?: typeof http.createServer;
  readonly renderOptions?: FactoryDashboardOptions;
  /** Enables `POST /settings`; throws `RangeError` to reject a change. */
  readonly updateCollection?: (change: CollectionSettingsChange) => void;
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

  const isSameBudget = (
    a: RateLimitBudgetState | null | undefined,
    b: RateLimitBudgetState | null | undefined,
  ): boolean => {
    if (a === b) return true;
    if (!a || !b) return false;
    return (
      a.requestsSent === b.requestsSent &&
      a.notModifiedHits === b.notModifiedHits &&
      a.remaining === b.remaining &&
      a.limit === b.limit &&
      a.resetAtIso === b.resetAtIso &&
      a.peakUtilizationRatio === b.peakUtilizationRatio
    );
  };

  interface CachedRenderState {
    readonly status: FleetStatusReport;
    readonly bottlenecks: BottlenecksReport;
    readonly traces: TraceQueryReport;
    readonly worktrees: WorktreeAuditReport | null | undefined;
    readonly budget: RateLimitBudgetState | null | undefined;
    readonly repoConventions: readonly RepoConventionSummary[] | undefined;
    readonly collectorKey: string | undefined;
    readonly history: DashboardSnapshot["history"];
    readonly mainRedDurationMs: number | null | undefined;
    readonly mainRedByRepo: readonly RepoMainRedBreakdown[] | undefined;
    readonly html?: string;
    readonly stateJson?: string;
    readonly bottlenecksJson?: string;
  }
  let renderCache: CachedRenderState | null = null;

  const ensureRenderCache = (snap: DashboardSnapshot): CachedRenderState => {
    const collectorKey = JSON.stringify(snap.collector);
    const history: DashboardSnapshot["history"] =
      Object.getOwnPropertyDescriptor(snap, "history")?.value;
    if (
      renderCache &&
      renderCache.status === snap.status &&
      renderCache.bottlenecks === snap.bottlenecks &&
      renderCache.traces === snap.traces &&
      renderCache.worktrees === snap.worktrees &&
      isSameBudget(renderCache.budget, snap.budget) &&
      renderCache.repoConventions === snap.repoConventions &&
      renderCache.history === history &&
      renderCache.collectorKey === collectorKey &&
      renderCache.mainRedDurationMs === snap.mainRedDurationMs &&
      renderCache.mainRedByRepo === snap.mainRedByRepo
    ) {
      return renderCache;
    }
    renderCache = {
      status: snap.status,
      bottlenecks: snap.bottlenecks,
      traces: snap.traces,
      worktrees: snap.worktrees,
      budget: snap.budget,
      repoConventions: snap.repoConventions,
      collectorKey,
      history,
      mainRedDurationMs: snap.mainRedDurationMs,
      mainRedByRepo: snap.mainRedByRepo,
    };
    return renderCache;
  };

  const server = createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const updateCollection = options.updateCollection;
    const settingsPost =
      method === "POST" &&
      updateCollection !== undefined &&
      (req.url ?? "").split("?")[0] === "/settings";
    if (method !== "GET" && method !== "HEAD" && !settingsPost) {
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
    if (settingsPost) {
      handleSettingsPost(req, {
        port: listeningPort,
        apply: updateCollection,
        sendJson: (code, error) =>
          sendResponse(res, code, JSON_TYPE, JSON.stringify({ error }), false),
        redirect: (location) => {
          res.writeHead(303, { location, "cache-control": "no-store" });
          res.end();
        },
      });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`);
    const snap = options.getSnapshot();
    const headOnly = method === "HEAD";
    const liveIntervalMs = snap.collector?.collection?.pollIntervalMs;
    const effectiveRenderOptions: FactoryDashboardOptions = {
      apiStateUrl: "/api/state",
      ...options.renderOptions,
      ...(options.renderOptions?.refreshIntervalSec && liveIntervalMs
        ? { refreshIntervalSec: Math.max(1, Math.round(liveIntervalMs / 1000)) }
        : {}),
    };

    if (HTML_ROUTES.has(url.pathname)) {
      const cache = ensureRenderCache(snap);
      const renderStart = performance.now();
      const html = url.search
        ? renderDashboardHtml(snap, effectiveRenderOptions, url.searchParams)
        : (cache.html ?? renderDashboardHtml(snap, effectiveRenderOptions));
      if (!url.search && cache.html === undefined) {
        renderCache = { ...cache, html };
      }
      res.setHeader(
        "Server-Timing",
        `render;dur=${(performance.now() - renderStart).toFixed(2)}`,
      );
      sendResponse(res, 200, "text/html; charset=utf-8", html, headOnly);
      return;
    }
    if (url.pathname === "/api/state") {
      const cache = ensureRenderCache(snap);
      let stateJson = cache.stateJson;
      if (stateJson === undefined) {
        const viewModel = buildDashboardViewModel(snap, {
          title: "Repository automation",
          ...effectiveRenderOptions,
        });
        stateJson = JSON.stringify(viewModel);
        renderCache = { ...cache, stateJson };
      }
      sendResponse(
        res,
        200,
        "application/json; charset=utf-8",
        stateJson,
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
      const cache = ensureRenderCache(snap);
      let bottlenecksJson = cache.bottlenecksJson;
      if (bottlenecksJson === undefined) {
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
        bottlenecksJson = JSON.stringify(payload);
        renderCache = { ...cache, bottlenecksJson };
      }
      sendResponse(
        res,
        200,
        "application/json; charset=utf-8",
        bottlenecksJson,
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
    if (url.pathname === "/healthz" || url.pathname === "/api/health") {
      const cycleCount = snap.collector?.cycleCount ?? 0;
      const initializing =
        snap.collector !== null &&
        snap.collector !== undefined &&
        snap.collector.discoveryMode !== "offline" &&
        cycleCount === 0;
      sendResponse(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify({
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
