const INTAKE_SUBMIT_PATH = "/v1/intake";
const INTAKE_HEALTH_PATH = "/v1/health";
const INTAKE_UPSTREAM_HEALTH_PATH = "/health";
const INTAKE_ATTACHMENT_PREFIX = "/v1/attachments/";
const RELAY_PATH_PREFIX = "/v1/";

const SUBMIT_METHODS = new Set(["POST", "OPTIONS"]);
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const NO_STORE_JSON_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
});

const FORWARDED_HEADERS = Object.freeze([
  "accept",
  "authorization",
  "cf-access-authenticated-user-email",
  "cf-access-jwt-assertion",
  "cf-connecting-ip",
  "content-length",
  "content-type",
  "origin",
  "user-agent",
  "x-feedback-token",
]);

function jsonError(status, error, extraHeaders = {}) {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: { ...NO_STORE_JSON_HEADERS, ...extraHeaders },
  });
}

function buildForwardedHeaders(sourceHeaders) {
  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = sourceHeaders.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  return headers;
}

function resolveRelayRoute(url) {
  const { pathname } = url;
  if (pathname === INTAKE_SUBMIT_PATH) {
    return {
      allowedMethods: SUBMIT_METHODS,
      allowHeader: "POST, OPTIONS",
      upstreamUrl: url.toString(),
    };
  }
  if (pathname === INTAKE_HEALTH_PATH) {
    const upstream = new URL(url.toString());
    upstream.pathname = INTAKE_UPSTREAM_HEALTH_PATH;
    return {
      allowedMethods: READ_METHODS,
      allowHeader: "GET, HEAD, OPTIONS",
      upstreamUrl: upstream.toString(),
    };
  }
  if (
    pathname.startsWith(INTAKE_ATTACHMENT_PREFIX) &&
    pathname.length > INTAKE_ATTACHMENT_PREFIX.length
  ) {
    return {
      allowedMethods: READ_METHODS,
      allowHeader: "GET, HEAD, OPTIONS",
      upstreamUrl: url.toString(),
    };
  }
  return null;
}

export async function relayPreviewRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(RELAY_PATH_PREFIX)) {
    if (typeof env?.ASSETS?.fetch !== "function") {
      return jsonError(503, "Static assets binding is not configured");
    }
    return await env.ASSETS.fetch(request);
  }

  const route = resolveRelayRoute(url);
  if (!route) {
    return jsonError(404, "Not found");
  }

  const method = request.method.toUpperCase();
  if (!route.allowedMethods.has(method)) {
    return jsonError(405, "Method not allowed", { allow: route.allowHeader });
  }

  if (typeof env?.INTAKE?.fetch !== "function") {
    return jsonError(503, "Intake relay binding is not configured");
  }

  const headers = buildForwardedHeaders(request.headers);
  const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  const forwarded = new Request(route.upstreamUrl, {
    method,
    headers,
    ...(hasBody ? { body: request.body, duplex: "half" } : {}),
  });
  return await env.INTAKE.fetch(forwarded);
}

export default {
  async fetch(request, env) {
    return await relayPreviewRequest(request, env);
  },
};
